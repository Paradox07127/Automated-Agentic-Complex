"""The inline [name:value] markers of a reply (C3): KINDS lists them, and the prompt's rules and the parser come from it."""
from collections import namedtuple
import re

from motion.catalog import ACTS

# C1 intent enum.
INTENTS = {"none", "idle", "listen", "think", "greet", "acknowledge", "explain",
           "offer", "uncertain", "reassure", "celebrate", "apologize"}
# shared with the renderer's face
EMOTIONS = {"happy", "sad", "angry", "surprised", "afraid", "shy", "worried", "puzzled", "serious", "confident",
            "sulky", "disdain", "hurt", "sleepy", "calm"}
# Longest bracket run treated as a possible marker; longer ones are plain text.
MAX_MARKER = 64
MOTION_PARTS, MOTION_TOTAL = 3, 10  # motions of one marker and the seconds they may last together
MAX_LINK_TARGET = 300  # longest "(target)" held back as a Markdown link's; a longer one stays text
_ELEMENT = re.compile(r"^#\d{1,4}$")
MOTION_TEXT = re.compile(r"[^\[\]|>\n]{1,160}")  # an act in words, or the name of one of her motions
_MOTION = re.compile(rf"^({MOTION_TEXT.pattern})\|(\d+(?:\.\d+)?)$")
MOTION_SECONDS = (1, 6)
_SPARING = ("Motions give a line weight: give one to a line that carries a clear feeling or gesture, such as a greeting, "
            "good news, comfort, embarrassment or a goodbye, and match it to that feeling; ordinary answers, explanations "
            "and reports get none. ")
# INTENTS and EMOTIONS are sorted so the prompt stays byte-stable
INTENT_RULE = ("Start every reply with one intent marker [intent:name], the name one of: " + ", ".join(sorted(INTENTS))
               + ". The text follows it directly; write no other bracket marker unless a rule below gives one.")
EMOTION_RULE = ("A reply may put one emotion marker [emotion:name] right after the intent marker, and another right "
                "before a clause where the feeling changes, the name one of: " + ", ".join(sorted(EMOTIONS))
                + "; a neutral line has none.")
POINT_RULE = ("When this turn's material holds the user's window as its controls, one per numbered line, you can show the "
              "user where something is: put [point:#number] at the start of the sentence that talks about it, the number "
              "being the one that starts that control's line. At most 6 per reply, and none when you are not sure which "
              "line it is; without such a window in the material, write no [point:] marker.")
MOTION_RULE = ("You also have a body on the desktop: a marker [motion:what you do|seconds] makes your whole body act, "
               "e.g. [motion:thinks with a hand on the chin|3] (this shows the format; pick the act from this "
               "line's feeling). " + _SPARING + "Write what a silent video of you would show, as its caption: one or two simple "
               "actions in plain words, {}, with left, right, up, down, forward or backward where it matters. Act on the spot: turn, "
               "crouch, jump or dance as you like; only avatar_move takes you to another place. No angles or distances, single "
               "fingers, faces or speech. Seconds 1 to 6. Join up to three acts that follow each other with >, each a verb first "
               "and its own seconds last, at most 10 seconds together: [motion:stretches both arms up|2 > waves with the right "
               "hand|2]. At most one marker per reply, after the intent marker.")
MOTION_PHRASES = (" Motions you already know: {}. When the one you want means the same as one of these, copy it "
                  "into [motion:] exactly, whatever its language; it plays most naturally. Otherwise describe your own.")
MOTION_OWN = (" These also come out well: {}. Your own act is welcome when the moment asks for something none of them shows: name an "
              "everyday action, a sport, a dance or an imitation that anyone would recognise in a silent video. A nod, a shake or a "
              "tilt of the head alone does not show; give the arms something to do with it.")
GAME_MOTION_RULE = ("You also have a body on the desktop: a marker [motion:phrase|seconds] makes your whole body play one of "
                    "your ready motions. A whole greeting with one reads [intent:greet][emotion:happy][motion:{0}|3] and then "
                    "the words (this shows the format; pick the act from this line's feeling). "
                    + _SPARING + "Copy the phrase exactly from this list, without rewording or describing any other act; "
                    "if none fits the feeling, leave the marker out: {1}. Seconds 1 to 6, at most one per reply, after the "
                    "intent marker.")
MOTION_SIT = (" When asked simply to sit down, use the exact motion phrase 'sits down' on its own. "
              "A motion is a request. Avoid claiming it has already happened.")


def _motions(value):
    parts = [_MOTION.match(part.strip()) for part in value.split(">")]
    found = [(part.group(1).strip(), float(part.group(2))) for part in parts if part]
    if len(found) == len(parts) <= MOTION_PARTS and sum(s for _, s in found) <= MOTION_TOTAL \
            and all(MOTION_SECONDS[0] <= s <= MOTION_SECONDS[1] for _, s in found):
        return found


def _motion_rule(motion, phrases, english):
    if not motion or motion == "game" and not phrases:
        return ""
    known = "; ".join(phrases)
    if motion == "game":
        rule = GAME_MOTION_RULE.format(phrases[0], known)
    else:
        rule = MOTION_RULE.format("in English whatever language you speak" if english else "in the language of your reply or in English") \
            + (MOTION_PHRASES.format(known) if phrases else "") + MOTION_OWN.format("; ".join(act for act in ACTS if act not in phrases))
    return rule + (MOTION_SIT if "sits down" in phrases else "")


# rule: render_persona's (motion, motion_phrases, motion_english) -> the prompt's rule, "" while the feature is off;
# read: the text after "name:" -> its value, None for a marker to drop; refusal: what the trace calls a dropped one.
Kind = namedtuple("Kind", "rule read refusal limit", defaults=("invalid", MAX_MARKER))
KINDS = {  # in the order of their rules in the prompt
    "intent": Kind(lambda *_: INTENT_RULE, lambda name: name if name in INTENTS else None, "unknown"),
    "emotion": Kind(lambda *_: EMOTION_RULE, lambda name: name if name in EMOTIONS else None, "unknown"),
    "motion": Kind(_motion_rule, _motions, limit=200 * MOTION_PARTS),
    "point": Kind(lambda *_: POINT_RULE, lambda element: element[1:] if _ELEMENT.match(element) else None),
}
_NAMES = "|".join(KINDS)
MARKER = re.compile(rf"\[(?:{_NAMES}):[^\[\]\n]*\]")
_INNER = re.compile(rf"^({_NAMES}):(.*)$")
_CUT = re.compile(rf"\[({_NAMES}):[^\]]*$")
# A marker of a whole answer: in one line, closed or cut off by the answer's end, and no longer than MarkerStream takes.
_MARKED = re.compile("(?:" + "|".join(rf"\[{name}:(?=[^\[\]\n]{{0,{kind.limit - len(name) - 2}}}(?:\]|\Z))"
                                      for name, kind in KINDS.items()) + r")[^\[\]\n]*(?:\]|\Z)")
_HALF = re.compile(r"\[(?:" + "|".join(name[:n] for name in KINDS for n in range(1, len(name) + 1)) + r")\Z")
_FENCE = re.compile(r"(`{3,})")
_CODE_EDGE = re.compile(r"`+|\n")
SOUNDS = ("[笑]", "[叹气]", "[咳嗽]", "[清嗓子]", "(laugh)", "(sigh)", "(cough)", "(clears throat)")
SOUND = re.compile("|".join(map(re.escape, SOUNDS)))


def _target_end(after):
    """Index of the ")" closing the "(" that after starts with, past nested pairs and escapes; -1 while open."""
    depth, at = 0, 0
    while at < len(after):
        if after[at] == "\\":
            at += 1
        elif after[at] == "(":
            depth += 1
        elif after[at] == ")":
            depth -= 1
            if not depth:
                return at
        at += 1
    return -1


def _code_after(code, edge):
    """The code (its fence, a backtick or "") the text is in after a run of backticks or a line end; inline code ends with its line."""
    if edge == "\n":
        return "" if code == "`" else code
    if len(code) >= 3:
        return "" if len(edge) >= len(code) else code
    return edge if len(edge) >= 3 else "" if code else "`"


def unsounded(text):
    shown = Unsounded()
    return shown.feed(text) + shown.close()


def unmarked(text):
    """A whole answer as the user reads it: no markers, none cut off at its end, no inline sounds; links stay."""
    parts, code = _FENCE.split(text), ""
    for at, part in enumerate(parts):
        if at % 2:
            code = _code_after(code, part)
        elif not code:
            parts[at] = _MARKED.sub("", part)
    if not code:
        parts[-1] = _HALF.sub("", parts[-1])
    return unsounded("".join(parts)).strip()


class Unsounded:
    def __init__(self):
        self._held = ""
        self._code = ""

    def feed(self, text):
        data, self._held, out = self._held + text, "", []
        while data:
            edge = _CODE_EDGE.search(data)
            part, data = (data, "") if edge is None else (data[:edge.start()], data[edge.start():])
            if not self._code:
                part = SOUND.sub("", part)
                if not data:
                    cut = next((at for at in range(max(0, len(part) - max(map(len, SOUNDS))), len(part))
                                if any(sound.startswith(part[at:]) for sound in SOUNDS)), len(part))
                    part, self._held = part[:cut], part[cut:]
            out.append(part)
            if edge is None:
                break
            if edge[0] == data != "\n":  # more backticks may follow
                self._held = data
                break
            self._code = _code_after(self._code, edge[0])
            out.append(edge[0])
            data = data[len(edge[0]):]
        return "".join(out)

    def close(self):
        text, self._held = self._held, ""
        return text


class MarkerStream:
    def __init__(self):
        self._pending = ""
        self._code = ""
        self._returned = 0
        self.found = {name: [] for name in KINDS}  # (its place in the text returned, its value) of each valid marker
        self.elements = self.found["point"]
        self.dropped = []

    @property
    def motions(self):
        return [parts for _, parts in self.found["motion"]]

    def feed(self, chunk):
        lifted = [(self.found[name], len(self.found[name])) for name in ("intent", "emotion")]
        text = self._feed(chunk)
        self._returned += len(text)
        return (text, *([value for _, value in found[seen:]] for found, seen in lifted))

    def _feed(self, chunk):
        data, self._pending = self._pending + chunk, ""
        text = []
        while data:
            start = -1 if len(self._code) >= 3 else data.find("[")
            edge = _CODE_EDGE.search(data)
            if edge and (start < 0 or edge.start() < start):
                text.append(data[:edge.start()])
                if edge.end() == len(data) and edge[0] != "\n":  # more backticks may follow
                    self._pending = edge[0]
                    break
                self._code = _code_after(self._code, edge[0])
                text.append(edge[0])
                data = data[edge.end():]
                continue
            if start < 0:
                text.append(data)
                break
            text.append(data[:start])
            data = data[start:]
            end = data.find("]")
            inner = data[1:end] if end > 0 else data[1:]
            limit = next((kind.limit for name, kind in KINDS.items() if data.startswith(f"[{name}:")), MAX_MARKER)
            ticks = inner.count("`") if end > 0 else 0
            if "[" in inner or ticks % 2 or ticks and self._code or (end < 0 and len(data) > limit) or end > limit:
                text.append("[")
                data = data[1:]
                continue
            if end < 0:
                self._pending = data
                break
            match = _INNER.match(inner)
            if match is None:
                after = data[end + 1:]
                close = _target_end(after) if after.startswith("(") else -1
                linkable = not self._code and data[:end + 1] not in SOUNDS
                if linkable and (not after or after.startswith("(") and close < 0 and len(after) <= MAX_LINK_TARGET
                                 and not any(c.isspace() for c in after)):
                    self._pending = data
                    break
                if linkable and close > 1 and not any(c.isspace() for c in after[1:close]) \
                        and after[:close + 1] not in SOUNDS:
                    text.append(inner)
                    data = after[close + 1:]
                    continue
                text.append(data[:end + 1])
            else:
                kind = KINDS[match[1]]
                if (value := kind.read(match[2])) is None:
                    self.dropped.append({"kind": match[1], "reason": kind.refusal})
                else:
                    self.found[match[1]].append((self._returned + sum(map(len, text)), value))
            data = data[end + 1:]
        return "".join(text)

    def close(self):
        text, self._pending = self._pending, ""
        cut = _CUT.match(text)
        kind = cut.group(1) if cut else next((k for k in KINDS if len(text) > 1 and f"[{k}:".startswith(text)), None)
        if kind:
            self.dropped.append({"kind": kind, "reason": "cut_off"})
        return ("" if kind else text), [], []
