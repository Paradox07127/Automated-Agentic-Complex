import functools
import os
import re

from character.behavior import category
from observation.activity import FAILURE_EVENTS, FAILURE_KEYWORDS
from observation.blacklist import HIDDEN

DOING_NAMES = {"coding": "writing code", "reading": "reading", "typing": "writing or messaging", "watching": "watching a video",
               "gaming": "playing a game", "meeting": "in a meeting", "sharing": "sharing their screen"}

CODE_KINDS = {"coding", "terminal"}
TYPED_WINDOW = 300.0  # seconds of value events for backspace
ERROR_WINDOW = 600.0  # seconds of value events and failures for repeat_error and fail_loop
ERROR_TAIL = 20
REPEAT_MIN = 2
REPEAT_ALONE = 3
STUCK_CLUES = 2
FAIL_LOOP = 2
BACKSPACE_EVENTS = 3
BACKSPACE_SHARE = 0.4  # shrink over the positive growth
ON_MIND_WINDOW = 120.0
ON_MIND_MAX = 60
BLOCKER_MAX = 80
THREAD_DEPTH = 8
SUCCESS = "done"
SEARCH_ROLES = {"AXSearchField", "AXComboBox"}
SEARCH_LABELS = ("搜索", "search", "查找", "検索")
SENTENCE = re.compile(r"[。！？.!?\n]")
HEX = re.compile(r"\b0x[0-9a-fA-F]+\b|\b[0-9a-fA-F]{7,}\b")
PATH = re.compile(r"[~.\w-]*/[^\s:'\"()]+")
DIGITS = re.compile(r"\d+")


def derive(events, inputs, scene, now):
    focus = inputs["focus"]
    hidden = focus is None or focus.get("app") == HIDDEN["app"]
    kind = None if hidden else category(focus)
    typed = [(e, gain) for e, gain in _typed(events) if now - e["ts"] <= TYPED_WINDOW]
    repeats = {line: seen for line, seen in _errors(events, now).items() if len(seen) >= REPEAT_MIN}
    clues = _clues(typed, _outcomes(inputs, scene, now), repeats) if scene["activity"] == "coding" else 0
    stuck = clues >= STUCK_CLUES or clues > 0 and max(map(len, repeats.values()), default=0) >= REPEAT_ALONE
    blocker = None
    if stuck:
        blocker = max((seen[-1] for seen in repeats.values()), default=(None, None))[1]
        blocker = blocker and blocker[:BLOCKER_MAX]
    return {"stuck": stuck, "thread": _thread(events, focus, hidden) or scene["subject"],
            "on_mind": _on_mind(events, focus, kind, now), "blocker": blocker}


def _typed(events):
    lengths, out = {}, []
    for e in events:
        if e["kind"] != "value":
            continue
        n = e.get("value_len")
        if n is None and e.get("value") is not None:
            n = len(e["value"])
        key = (e.get("bundle_id") or e.get("app"), e.get("doc") or e.get("window"), e.get("role"), e.get("label"))
        out.append((e, 0 if n is None or key not in lengths else n - lengths[key]))
        if n is not None:
            lengths[key] = n
    return out


def _error_lines(value):
    return [line.strip() for line in value.splitlines()[-ERROR_TAIL:] if any(k in line for k in FAILURE_KEYWORDS)]


def _normal(line):
    return " ".join(DIGITS.sub("#", PATH.sub("/", HEX.sub("#", line))).split())


def _errors(events, now):
    seen, normal_of = {}, {}
    for e in events:
        if e["kind"] == "value" and e.get("value") and now - e["ts"] <= ERROR_WINDOW:
            lines = _error_lines(e["value"])
            normal_of.update((line, _normal(line)) for line in lines if line not in normal_of)
            for normal, line in {normal_of[line]: line for line in lines}.items():
                seen.setdefault(normal, []).append((e["ts"], line))
    return seen


def _outcomes(inputs, scene, now):
    marks = sorted((e["ts"], e["kind"] in FAILURE_EVENTS) for e in inputs["events"]
                   if (e["kind"] in FAILURE_EVENTS or e["kind"] == SUCCESS) and now - e["ts"] <= ERROR_WINDOW)
    if scene["failed"] and not any(failed for _, failed in marks):
        marks.append((now, True))
    return marks


def _clues(typed, marks, repeats):
    clues = 1 if repeats else 0
    run = 0
    for _, failed in marks:
        run = run + 1 if failed else 0
        if run >= FAIL_LOOP:
            clues += 1
            break
    shrink = sum(e.get("shrink") or 0 for e, _ in typed)
    if len(typed) >= BACKSPACE_EVENTS and shrink > 0 \
            and shrink >= BACKSPACE_SHARE * sum(max(gain, 0) for _, gain in typed):
        clues += 1
    return clues


def _kind(event, focus, kind):
    bundle = event.get("bundle_id")
    if focus is not None and bundle and bundle == focus.get("bundle_id"):
        return kind
    return category({"bundle_id": bundle})


@functools.lru_cache(maxsize=256)
def _git_root(doc):
    path = os.path.dirname(doc)
    for _ in range(THREAD_DEPTH):
        if os.path.exists(os.path.join(path, ".git")):
            return os.path.basename(path) or None
        if os.path.dirname(path) == path:
            break
        path = os.path.dirname(path)
    return None


def _thread(events, focus, hidden):
    if hidden:
        return None
    doc = next((e["doc"] for e in reversed(events) if e["kind"] != "prompt" and e.get("doc")
                and e.get("bundle_id") == focus.get("bundle_id")), None)
    if doc is None or not os.path.isabs(doc):
        return None
    return _git_root(doc)


def _on_mind(events, focus, kind, now):
    for e in reversed(events):
        if now - e["ts"] > ON_MIND_WINDOW:
            break
        source = _source(e, focus, kind)
        sentences = [s.strip() for s in SENTENCE.split(e.get("value") or "") if s.strip()]
        if source and sentences:
            return {"text": sentences[-1][:ON_MIND_MAX], "source": source, "ts": e["ts"]}
    return None


def _source(event, focus, kind):
    if event["kind"] == "prompt":
        return "prompt"
    if event["kind"] != "value":
        return None
    role, label = event.get("role"), (event.get("label") or "").casefold()
    if role in SEARCH_ROLES or any(word in label for word in SEARCH_LABELS):
        return "search"
    if role == "AXTextField" or role == "AXTextArea" and _kind(event, focus, kind) not in CODE_KINDS:
        return "field"
    return None


class BeforeAway:
    """What the user did before they last left."""

    def __init__(self):
        self.clear()

    def clear(self):
        self._present = self._before = self._absence = None

    def update(self, scene, now, absence):
        """scene: {activity, thread, on_mind, stuck, blocker}; absence: user_now's {id, since} or None."""
        if absence is None:
            self._present = {**scene, "ts": now}
        elif absence["id"] != self._absence:
            self._before, self._absence = self._present, absence["id"]
        return self._before
