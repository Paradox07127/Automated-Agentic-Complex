import functools
import os
import re

from character.behavior import category
from observation.activity import window_of
from observation.blacklist import HIDDEN

DOING_NAMES = {"coding": "writing code", "reading": "reading", "typing": "writing or messaging", "watching": "watching a video",
               "gaming": "playing a game", "meeting": "in a meeting", "sharing": "sharing their screen"}

CODE_KINDS = {"coding", "terminal"}
READ_WINDOW = 600.0  # seconds of records that tell what the user does
ON_MIND_WINDOW = 120.0
ON_MIND_MAX = 60
PROMPT_MAX = 500  # characters of a prompt its last sentence is taken from
THREAD_DEPTH = 8
SEARCH_ROLES = {"AXSearchField", "AXComboBox"}
SEARCH_LABELS = ("搜索", "search", "查找", "検索")
SENTENCE = re.compile(r"[。！？.!?\n]")


def derive(records, prompts, focus, subject, now):
    """records: the timeline's inputs(); prompts: the coding log's; subject: observation.activity's of focus."""
    hidden = focus is None or focus.get("app") == HIDDEN["app"]
    kind = None if hidden else focus.get("app_category") or category(focus)
    return {"thread": _thread(records, focus, hidden) or subject, "on_mind": _on_mind(records, prompts, focus, kind, now)}


def _target(r, key):
    return (r["target"] or {}).get(key)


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
    window = window_of(focus)
    doc = next((r["doc"] for r in reversed(records) if (r["kind"] == "focus" or r["doc"]) and window_of(r) == window), None)
    if doc is None or not os.path.isabs(doc):
        return None
    return _git_root(doc)


def _on_mind(records, prompts, focus, kind, now):
    told = [(p["at"], "prompt", p["text"][-PROMPT_MAX:]) for p in prompts] \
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
        """scene: {activity, thread, on_mind}; absence: user_now's {id, since} or None."""
        if absence is None:
            self._present = {**scene, "ts": now}
        elif absence["id"] != self._absence:
            self._before, self._absence = self._present, absence["id"]
        return self._before
