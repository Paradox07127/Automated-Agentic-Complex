"""Deterministic commands checked before the LLM; anything else returns None."""
import functools
import re

# English keys are matched lower-cased.
_EXACT = {"停下": "stop", "停": "stop", "停一下": "stop", "别说了": "stop", "闭嘴": "stop",
          "拒绝": "deny", "不批准": "deny", "驳回": "deny",
          "静音": "mute", "取消静音": "unmute", "解除静音": "unmute",
          **dict.fromkeys(("stop", "stop talking", "be quiet", "quiet", "shut up", "hush",
                           "止まって", "やめて", "黙って", "ストップ", "静かに", "静かにして"), "stop"),
          **dict.fromkeys(("deny", "deny it", "reject", "reject it", "decline", "don't approve",
                           "拒否", "拒否して", "却下", "却下して", "承認しない"), "deny"),
          **dict.fromkeys(("mute", "ミュート", "ミュートして"), "mute"),
          **dict.fromkeys(("unmute", "ミュート解除", "ミュートを解除して"), "unmute")}


@functools.lru_cache(maxsize=32)
def _prefix(names):
    names = sorted(names, key=len, reverse=True)  # a longer name wins over a name it starts with
    # A name ending in a Latin letter is not one when a Latin letter follows: `Un` does not open `unmute`.
    name = rf"(?:{'|'.join(map(re.escape, names))})(?!(?<=[A-Za-z])[A-Za-z])"
    return re.compile(rf"^(?:{name}[，,\s]*)?(?:请|\bplease\b)?[，,\s]*", re.IGNORECASE)


_ENDS = "。！!？?，,~～."
_COURTESY = re.compile(r"(?:吧|\bplease|ください)$", re.IGNORECASE)


def _strip_end(text):
    """text without its trailing whitespace and ending punctuation."""
    end = len(text)
    while end and (text[end - 1].isspace() or text[end - 1] in _ENDS):
        end -= 1
    return text[:end]


def parse_command(text, names):
    """names: the character names that may open a command, whoever is on screen."""
    core = _prefix(tuple(names)).sub("", text.strip(), count=1)
    core = _strip_end(_COURTESY.sub("", _strip_end(core), count=1))
    if core.lower() in _EXACT:
        return {"action": _EXACT[core.lower()]}
    return None
