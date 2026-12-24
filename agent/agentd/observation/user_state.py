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
PROMPT_MAX = 500  # characters of a prompt its last sentence is taken from
THREAD_DEPTH = 8
SUCCESS = "done"
SEARCH_ROLES = {"AXSearchField", "AXComboBox"}
SEARCH_LABELS = ("搜索", "search", "查找", "検索")
SENTENCE = re.compile(r"[。！？.!?\n]")
HEX = re.compile(r"\b0x[0-9a-fA-F]+\b|\b[0-9a-fA-F]{7,}\b")
PATH = re.compile(r"[~.\w-]*/[^\s:'\"()]+")
DIGITS = re.compile(r"\d+")


def derive(records, prompts, inputs, scene, now):
    """records: the timeline's inputs(); prompts: the coding log's."""
    focus = inputs["focus"]
    hidden = focus is None or focus.get("app") == HIDDEN["app"]
    kind = None if hidden else category(focus)
    typed = [(e, gain) for e, gain in _typed(records) if now - e["ts"] <= TYPED_WINDOW]
    repeats = {line: seen for line, seen in _errors(records, now).items() if len(seen) >= REPEAT_MIN}
    clues = _clues(typed, _outcomes(inputs, scene, now), repeats) if scene["activity"] == "coding" else 0
    stuck = clues >= STUCK_CLUES or clues > 0 and max(map(len, repeats.values()), default=0) >= REPEAT_ALONE
    blocker = None
    if stuck:
        blocker = max((seen[-1] for seen in repeats.values()), default=(None, None))[1]
        blocker = blocker and blocker[:BLOCKER_MAX]
    return {"stuck": stuck, "thread": _thread(records, focus, hidden) or scene["subject"],
            "on_mind": _on_mind(records, prompts, focus, kind, now), "blocker": blocker}


def _target(r, key):
    return (r["target"] or {}).get(key)


def _typed(records):
    lengths, out = {}, []
    for r in records:
        if r["value_len"] is None and r["text"] is None and r["edits"] is None:
            continue
        n = len(r["text"]) if r["value_len"] is None and r["text"] is not None else r["value_len"]
        key = (r["bundle_id"] or r["app"], r["doc"] or r["window_title"], _target(r, "role"), _target(r, "title"))
        out.append((r, 0 if n is None or key not in lengths else n - lengths[key]))
        if n is not None:
            lengths[key] = n
    return out


def _error_lines(value):
    return [line.strip() for line in value.splitlines()[-ERROR_TAIL:] if any(k in line for k in FAILURE_KEYWORDS)]


def _normal(line):
    return " ".join(DIGITS.sub("#", PATH.sub("/", HEX.sub("#", line))).split())


def _errors(records, now):
    seen, normal_of = {}, {}
    for r in records:
        if r["text"] and now - r["ts"] <= ERROR_WINDOW:
            lines = _error_lines(r["text"])
            normal_of.update((line, _normal(line)) for line in lines if line not in normal_of)
            for normal, line in {normal_of[line]: line for line in lines}.items():
                seen.setdefault(normal, []).append((r["ts"], line))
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
    shrink = sum(r["shrink"] or 0 for r, _ in typed)
    if len(typed) >= BACKSPACE_EVENTS and shrink > 0 \
            and shrink >= BACKSPACE_SHARE * sum(max(gain, 0) for _, gain in typed):
        clues += 1
    return clues


def _kind(record, focus, kind):
    bundle = record["bundle_id"]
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


def _thread(records, focus, hidden):
    if hidden:
        return None
    doc = next((r["doc"] for r in reversed(records) if r["doc"] and r["bundle_id"] == focus.get("bundle_id")), None)
    if doc is None or not os.path.isabs(doc):
        return None
    return _git_root(doc)


def _on_mind(records, prompts, focus, kind, now):
    told = [(p["at"], "prompt", p["text"][:PROMPT_MAX]) for p in prompts] \
        + [(r["ts"], source, r["text"]) for r in records if r["text"] and (source := _source(r, focus, kind))]
    for ts, source, text in sorted(told, reverse=True):
        if now - ts > ON_MIND_WINDOW:
            break
        sentences = [s.strip() for s in SENTENCE.split(text) if s.strip()]
        if sentences:
            return {"text": sentences[-1][:ON_MIND_MAX], "source": source, "ts": ts}
    return None


def _source(record, focus, kind):
    role, label = _target(record, "role"), (_target(record, "title") or "").casefold()
    if role in SEARCH_ROLES or any(word in label for word in SEARCH_LABELS):
        return "search"
    if role == "AXTextField" or role == "AXTextArea" and _kind(record, focus, kind) not in CODE_KINDS:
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
