"""The live session's own record of desktop writes. It outlives any one reply or turn, so a regenerated
plan can never send a write again whose result is unknown or already confirmed."""
from dataclasses import dataclass, field
import itertools
import threading

from live.desktop import canonical

PLANNED, REFUSED, DISPATCHING, ACCEPTED, VERIFIED, UNKNOWN, CANCELLED = (
    "planned", "refused", "dispatching", "accepted", "verified", "unknown", "cancelled")

# The only legal moves: event -> {from state: to state}. Anything else raises.
MOVES = {
    "begin": {PLANNED: DISPATCHING},
    "accept": {DISPATCHING: ACCEPTED},
    "verify": {DISPATCHING: VERIFIED, ACCEPTED: VERIFIED},
    "fail_before_dispatch": {PLANNED: REFUSED, DISPATCHING: REFUSED},
    "lose": {DISPATCHING: UNKNOWN, ACCEPTED: UNKNOWN},
    "cancel": {PLANNED: CANCELLED},
    "settle_late": {UNKNOWN: VERIFIED, ACCEPTED: VERIFIED},
    "resolve_done": {UNKNOWN: VERIFIED},
    "resolve_absent": {UNKNOWN: REFUSED},
}

# A step with the same identity in one of these states may have changed, or did change, the desktop.
_SENT = (DISPATCHING, ACCEPTED, UNKNOWN, VERIFIED)
# A native press and a pixel click on the same named control are one write.
_KINDS = {"press": "click"}


class IllegalTransition(Exception):
    pass


@dataclass(frozen=True)
class Step:
    """One authorized desktop write. The identity is (kind, window, element, role, payload, occurrence),
    together with the task it is planned under:
    - kind: the native action, with a press and a click on the same control counted as one;
    - window: (pid, window id), so the same label in another window is another write;
    - element: the window-local point of a click or drag at coordinates, whose title is only the model's
      word for it; else the canonical control title, else the native element id. The title comes first
      for a native element action because a regenerated reply resolves the same control again by its name;
    - role: the control role, when the caller knows it;
    - payload: the text for a fill or an insertion, the key chord for a key press, the end point of a drag;
      a different text into the same field is a different write;
    - occurrence: 1 unless the user asked for the same operation again ("press Next twice" is 1 and 2).
    The response id and line number are not part of it: a regenerated reply proposing the same
    operation must be recognised as the same step. target and authorization are kept, not compared."""
    kind: str
    window: tuple
    element: str = ""
    role: str = ""
    payload: str = ""
    occurrence: int = 1
    target: object = field(default=None, compare=False)
    authorization: object = field(default=None, compare=False)

    @classmethod
    def of(cls, action, window, *, role="", occurrence=1, authorization=None):
        params = action.params
        kind = params["action"]
        if "x" in params and not params.get("element_id"):
            element = f"{round(params['x'])},{round(params['y'])}"
        elif action.title:
            element = canonical(action.title)
        elif params.get("element_id"):
            element = str(params["element_id"])
        else:
            element = ""
        if kind == "key":
            payload = "+".join((*params.get("modifiers", ()), params["key"]))
        elif kind == "drag":
            payload = f"{round(params['to_x'])},{round(params['to_y'])}"
        else:
            payload = params.get("text", "")
        return cls(kind, tuple(window), element, role, payload, occurrence,
                   target={"title": action.title, "rect": action.rect, "params": dict(params)},
                   authorization=authorization)

    @property
    def identity(self):
        return _KINDS.get(self.kind, self.kind), self.window, self.element, self.role, self.payload, self.occurrence

    @property
    def place(self):
        return self.window, self.element


@dataclass
class _Entry:
    key: int
    task: object
    step: Step
    state: str = PLANNED
    reason: str = ""
    evidence: list = field(default_factory=list)


@dataclass(frozen=True)
class Entry:
    """A read-only copy of one step for agentd's own use. Never send it to the model; use view()."""
    key: int
    task: object
    step: Step
    state: str
    reason: str
    evidence: tuple


class ExecutionRecord:
    """One per live session. Turn worker and session thread may call it at once."""

    def __init__(self):
        self._lock = threading.Lock()
        self._keys = itertools.count(1)
        self._entries = {}  # key -> _Entry, in plan order

    def plan(self, task, step):
        with self._lock:
            key = next(self._keys)
            self._entries[key] = _Entry(key, task, step)
            return key

    def occurrence(self, task, step):
        """Which occurrence a new write like `step` is in `task`. Only a press verified before comes again as the next
        one, as Next does on each page; text, keys and drags already verified stay the same step, which begin refuses."""
        if _KINDS.get(step.kind, step.kind) != "click":
            return 1
        with self._lock:
            return 1 + sum(e.task == task and e.state == VERIFIED and e.step.identity[:-1] == step.identity[:-1]
                           for e in self._entries.values())

    def begin(self, key):
        """Return None when the step may be dispatched now, else why not. A refused step is final."""
        with self._lock:
            entry = self._get(key)
            if entry.state != PLANNED:
                raise IllegalTransition(f"begin from {entry.state}")
            same = next((e for e in self._entries.values() if e is not entry and
                         e.step.identity == entry.step.identity and e.task == entry.task and e.state in _SENT), None)
            reason = same.state if same else ("blocked" if self._blocked(entry.task, entry.step, key) else None)
            if reason:
                self._move(entry, "fail_before_dispatch", reason)
                return reason
            self._move(entry, "begin")
            return None

    def accept(self, key, evidence):
        self._event(key, "accept", evidence=evidence)

    def verify(self, key, evidence):
        self._event(key, "verify", evidence=evidence)

    def fail_before_dispatch(self, key, reason):
        """Only for a refusal that proves no native call began."""
        self._event(key, "fail_before_dispatch", reason)

    def lose(self, key):
        self._event(key, "lose", "lost")

    def cancel(self, key):
        self._event(key, "cancel", "cancelled")

    def settle_late(self, key, evidence):
        """A late native receipt may confirm its own step. It never creates, dispatches or reopens one."""
        with self._lock:
            entry = self._entries.get(key)
            if entry is None or entry.state not in MOVES["settle_late"]:
                return False
            self._move(entry, "settle_late", "late", evidence)
            return True

    def resolve_unknown(self, key, outcome, evidence=None):
        """The user or an independent read-back says whether the write took effect (True) or not (False)."""
        self._event(key, "resolve_done" if outcome else "resolve_absent", "resolved", evidence)

    def blocked(self, task, step):
        """True while an unknown write exists on the same control, or earlier in the same task."""
        with self._lock:
            return self._blocked(task, step, None)

    def tasks(self):
        with self._lock:
            return tuple(dict.fromkeys(e.task for e in self._entries.values()))

    def steps(self, task):
        with self._lock:
            return tuple(Entry(e.key, e.task, e.step, e.state, e.reason, tuple(e.evidence))
                         for e in self._entries.values() if e.task == task)

    def view(self, task, kinds=None):
        """What the model may see: the kind and state of each step, in plan order."""
        with self._lock:
            return [{"kind": e.step.kind, "state": e.state} for e in self._entries.values()
                    if e.task == task and (kinds is None or e.step.kind in kinds)]

    def _blocked(self, task, step, key):
        # A step not yet planned comes after every recorded one.
        return any(e.state == UNKNOWN and (e.step.place == step.place or e.task == task and (key is None or e.key < key))
                   for e in self._entries.values() if e.key != key)

    def _get(self, key):
        try:
            return self._entries[key]
        except KeyError:
            raise IllegalTransition(f"no step {key}") from None

    def _event(self, key, event, reason=None, evidence=None):
        with self._lock:
            self._move(self._get(key), event, reason, evidence)

    def _move(self, entry, event, reason=None, evidence=None):
        target = MOVES[event].get(entry.state)
        if target is None:
            raise IllegalTransition(f"{event} from {entry.state}")
        entry.state = target
        if reason is not None:
            entry.reason = reason
        if evidence is not None:
            entry.evidence.append(evidence)
