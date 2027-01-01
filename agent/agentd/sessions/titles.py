"""A coding session's title as one readable line, or None when the text holds nothing a person typed or can read."""
import re
import unicodedata

TITLE_MAX = 60  # characters of a session's title
MACHINE_BLOCK = re.compile(r"<(?P<tag>[A-Za-z][\w:.-]*)(?:\s[^<>]*)?>.*?</(?P=tag)\s*>", re.DOTALL)
TAG = re.compile(r"</?[A-Za-z][\w:.-]*(?:\s[^<>]*)?/?>")
ESCAPE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)?", re.DOTALL)
INTERRUPTED = re.compile(r"\[Request interrupted by user[^\]]*\]")
BIDI = frozenset("\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069")
FLAGS = re.compile("[\U0001f1e6-\U0001f1ff]*$")
JOINER = "\u200d"


def _unreadable(char):
    return char == "\ufffd" or char in BIDI or unicodedata.category(char) in ("Cc", "Cs", "Co")


def _extends(char):
    return char == JOINER or unicodedata.category(char) in ("Mn", "Mc", "Me") \
        or "\ufe00" <= char <= "\ufe0f" or "\U0001f3fb" <= char <= "\U0001f3ff" or "\U000e0020" <= char <= "\U000e007f"


def clean(text):
    if not isinstance(text, str):
        return None
    text = MACHINE_BLOCK.sub(" ", INTERRUPTED.sub(" ", ESCAPE.sub("", text)))
    text = " ".join("".join(" " if c.isspace() else "" if _unreadable(c) else c for c in text).split())
    if not any(unicodedata.category(c)[0] in "LN" for c in TAG.sub("", text)):
        return None
    if len(text) > TITLE_MAX:
        end = next((end for end in range(TITLE_MAX, 0, -1) if not _extends(text[end]) and text[end - 1] != JOINER), TITLE_MAX)
        text = text[:end - len(FLAGS.search(text, 0, end).group()) % 2]  # two letters make a flag
    return text.strip()
