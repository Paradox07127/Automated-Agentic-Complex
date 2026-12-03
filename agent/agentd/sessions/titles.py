"""A coding session's title as one readable line, or None when the text holds nothing a person typed or can read."""
import re
import unicodedata

TITLE_MAX = 60  # graphemes of a session's title
# api/hooks.py's MACHINE_BLOCK widened to every paired tag: CLI-injected context, command echoes and the user's own.
MACHINE_BLOCK = re.compile(r"<(?P<tag>[A-Za-z][\w:.-]*)(?:\s[^<>]*)?>.*?</(?P=tag)\s*>", re.DOTALL)
TAG = re.compile(r"</?[A-Za-z][\w:.-]*(?:\s[^<>]*)?/?>")
ESCAPE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)?", re.DOTALL)  # terminal sequences
# What Claude Code writes as a user record when the user interrupts a turn.
INTERRUPTED = re.compile(r"\[Request interrupted by user[^\]]*\]")
BIDI = frozenset("؜‎‏‪‫‬‭‮⁦⁧⁨⁩")
JOINER = "‍"


def _unreadable(char):
    return char == "�" or char in BIDI or unicodedata.category(char) in ("Cc", "Cs", "Co")


def _regional(char):
    return "\U0001f1e6" <= char <= "\U0001f1ff"


def _extends(char):
    """True for a character drawn as part of the one before it."""
    return char == JOINER or unicodedata.category(char) in ("Mn", "Mc", "Me") \
        or "︀" <= char <= "️" or "\U0001f3fb" <= char <= "\U0001f3ff" or "\U000e0020" <= char <= "\U000e007f"


def _graphemes(text):
    cluster = ""
    for char in text:
        paired = _regional(char) and len(cluster) == 1 and _regional(cluster)
        if cluster and not (cluster.endswith(JOINER) or paired or _extends(char)):
            yield cluster
            cluster = ""
        cluster += char
    if cluster:
        yield cluster


def clean(text):
    """text without tag blocks, terminal sequences, control characters and runs of whitespace, cut to TITLE_MAX
    graphemes; None unless a letter, digit or CJK character remains outside a tag."""
    if not isinstance(text, str):
        return None
    text = MACHINE_BLOCK.sub(" ", INTERRUPTED.sub(" ", ESCAPE.sub("", text)))
    text = " ".join("".join(" " if c.isspace() else "" if _unreadable(c) else c for c in text).split())
    if not any(unicodedata.category(c)[0] in "LN" for c in TAG.sub("", text)):
        return None
    return "".join(list(_graphemes(text))[:TITLE_MAX]).strip()
