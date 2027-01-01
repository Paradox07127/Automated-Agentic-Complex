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
# what a message of the user's may do to her: the kinds of character.mood.EVENTS that only words bring
FELT = {"praise": "they praise or thank you", "affection": "they care for you or comfort you", "play": "they joke or play with you",
        "good_news": "they share something good that happened to them", "confide": "they tell you what troubles them",
        "apology": "they apologize to you", "complaint": "they criticize you or are unhappy with what you did",
        "insult": "they swear at you or belittle you"}
CHAT = ("chat", 1)  # what any other message is
# Longest bracket run treated as a possible marker; longer ones are plain text.
MAX_MARKER = 64
MOTION_PARTS, MOTION_TOTAL = 3, 10  # motions of one marker and the seconds they may last together
MAX_LINK_TARGET = 300  # longest "(target)" held back as a Markdown link's; a longer one stays text
_ELEMENT = re.compile(r"^#\d{1,4}$")
_STICKER = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
MOTION_TEXT = re.compile(r"[^\[\]|>\n]{1,160}")  # an act in words, or the name of one of her motions
_MOTION = re.compile(rf"^({MOTION_TEXT.pattern})(?:\|(\d+(?:\.\d+)?))?$")
MOTION_SECONDS = (1, 6)
UNTIMED = 3  # s of an act whose seconds she left out
_SPARING = ("Motions give a line weight: give one to a line that carries a clear feeling or gesture, such as a greeting, "
            "good news, comfort, embarrassment or a goodbye, and match it to that feeling; ordinary answers, explanations "
            "and reports get none. ")
# INTENTS and EMOTIONS are sorted so the prompt stays byte-stable
INTENT_RULE = ("Start every reply with one intent marker [intent:name], the name one of: " + ", ".join(sorted(INTENTS))
               + ". The text follows it directly; write no other bracket marker unless a rule below gives one.")
EMOTION_RULE = ("A reply may put one emotion marker [emotion:name] before its first words, and another right "
                "before a clause where the feeling changes, the name one of: " + ", ".join(sorted(EMOTIONS))
                + "; a neutral line has none.")
POINT_RULE = ("When this turn's material holds the user's window as its controls, one per numbered line, you can show the "
              "user where something is: put [point:#number] at the start of the sentence that talks about it, the number "
              "being the one that starts that control's line. At most 6 per reply, and none when you are not sure which "
              "line it is; without such a window in the material, write no [point:] marker.")
FELT_RULE = ("When the user's message does something to you, put one marker [felt:kind|strength] right after the intent marker, before any "
             "other: [felt:praise|1] shows the format. The kind is one of: " + "; ".join(f"{kind} ({what})" for kind, what in FELT.items())
             + ". The strength is 1 ordinary, 2 clear or 3 strong. It says what this message does to you, not how you feel now and not the tone "
             "of your reply; judge this message alone, whatever your earlier replies carried. Questions, requests, small talk, words the user "
             "quotes or passes on and what they say about anyone or anything else do nothing to you: write none, and none when you are not sure.")
MOTION_RULE = ("You also have a body on the desktop: a marker [motion:what you do|seconds] makes your whole body act, "
               "e.g. [motion:thinks with a hand on the chin|3] (this shows the format; pick the act from this "
               "line's feeling). " + _SPARING + "Write what a silent video of you would show, as its caption: one or two simple "
               "actions in plain words, in English whatever language you speak, with left, right, up, down, forward or backward where it matters. Act on the spot: turn, "
               "crouch, jump or dance as you like; only avatar_move takes you to another place. No angles or distances, single "
               "fingers, faces or speech. Seconds 1 to 6, at least 3 for a full twirl. Join up to three acts that follow each other with >, each a verb first "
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
STICKER_RULE = ("You have small pictures of yourself, stickers, that the user sees in the chat window under your words. [sticker:name] as the very "
                "last thing of a reply sends one. Each name with what sending it tells the user: {}. Send one where a friend would: a greeting, "
                "thanks, a joke, good news, comfort, a goodbye, a small embarrassment. Pick it by what it tells the user, matching the words above "
                "it; most replies have none, and none goes with an error, a refusal, bad news or a long answer about work, nor twice in a row the "
                "same. At most one per reply, always after words of yours, and never name or describe it in them.")


def _motions(value):
    """What fits of the acts value asks for, or None when one of them cannot be read."""
    parts = [_MOTION.match(part.strip()) for part in value.split(">")]
    if not all(parts):
        return None
    found, left = [], MOTION_TOTAL
    for part in parts[:MOTION_PARTS]:
        seconds = min(max(float(part.group(2) or UNTIMED), MOTION_SECONDS[0]), MOTION_SECONDS[1], left)
        if seconds < MOTION_SECONDS[0]:
            break
        found.append((part.group(1).strip(), seconds))
        left -= seconds
    return found


def _felt(value):
    kind, _, strength = value.partition("|")
    return (kind, int(strength)) if kind in FELT and strength in ("1", "2", "3") else None


def _motion_rule(motion, phrases, *_):
    if not motion or motion == "game" and not phrases:
        return ""
    known = "; ".join(phrases)
    if motion == "game":
        rule = GAME_MOTION_RULE.format(phrases[0], known)
    else:
        rule = MOTION_RULE + (MOTION_PHRASES.format(known) if phrases else "") + MOTION_OWN.format("; ".join(act for act in ACTS if act not in phrases))
    return rule + (MOTION_SIT if "sits down" in phrases else "")


def _sticker_rule(*given):
    return STICKER_RULE.format("; ".join(f"{one['name']} ({one['means']})" for one in given[2])) if given[2] else ""


# rule: render_persona's (motion, motion_phrases, her stickers, whether her mood takes the message) -> the prompt's rule, "" while the
# feature is off; read: the text after "name:" -> its value, None for a marker to drop; refusal: what the trace calls a dropped one.
Kind = namedtuple("Kind", "rule read refusal limit", defaults=("invalid", MAX_MARKER))
KINDS = {  # in the order of their rules in the prompt
    "intent": Kind(lambda *_: INTENT_RULE, lambda name: name if name in INTENTS else None, "unknown"),
    "felt": Kind(lambda *given: FELT_RULE if given[-1] else "", _felt),
    "emotion": Kind(lambda *_: EMOTION_RULE, lambda name: name if name in EMOTIONS else None, "unknown"),
    "motion": Kind(_motion_rule, _motions, limit=200 * MOTION_PARTS),
    "point": Kind(lambda *_: POINT_RULE, lambda element: element[1:] if _ELEMENT.match(element) else None),
    "sticker": Kind(_sticker_rule, lambda name: name if _STICKER.match(name) else None),
}
_NAMES = "|".join(KINDS)
MARKER = re.compile(rf"\[(?:{_NAMES}):[^\[\]\n]*\]")
_INNER = re.compile(rf"^({_NAMES}):(.*)$")
_CUT = re.compile(rf"\[({_NAMES}):[^\]]*$")
# A marker of a whole answer: in one line, closed or cut off by the answer's end, and no longer than MarkerStream takes.
_MARKED = re.compile("(?:" + "|".join(rf"\[{name}:(?=[^\[\]\n]{{0,{kind.limit - len(name) - 2}}}(?:\]|\Z))"
                                      for name, kind in KINDS.items()) + r")[^\[\]\n]*(?:\]|\Z)")
_HALF = re.compile(r"\[(?:" + "|".join(name[:n] for name in KINDS for n in range(1, len(name) + 1)) + r")\Z")
# [felt:] is never the user's to read, in code neither, so of a broken one what can be told from her words goes.
_FELT_HEAD = re.compile(r"\[felt: ?[A-Za-z_]*(?: ?\| ?\d*)?")
_FELT = re.compile(rf"\[felt:[^\[\]\n]{{0,{MAX_MARKER - 6}}}\]|{_FELT_HEAD.pattern}|\[f(?:e(?:lt?)?)?\Z")
_FELT_AT = re.compile(r"\[(?:felt:|(?:f(?:e(?:lt?)?)?)?\Z)")
_FENCE = re.compile(r"(`{3,})")
_CODE_EDGE = re.compile(r"`+|\n")
SOUNDS = ("[笑]", "[叹气]", "[咳嗽]", "[清嗓子]", "(laugh)", "(sigh)", "(cough)", "(clears throat)")
SOUND = re.compile("|".join(map(re.escape, SOUNDS)))
# A formula, as the page's parser reads it (web/src/features/markdown/parse.ts; protocol/voice/formula-cases.json tests both):
# $$…$$, \[…\] and \(…\) run over line ends but not over a blank line; $…$ stays in its line, touches its marks, and is no
# amount (digits, then Chinese or Japanese) and no prose (outside braces, two words in a row, or a word, Han or kana and then
# a full-width sentence mark).
_CJK = "\u3000-\u30ff\u3400-\u9fff\uff00-\uffef"
_HAN = "[\u3040-\u30ff\u3400-\u9fff]"
_STOP = "[，。、；：！？]"
_WORD = rf"(?:(?<![\\A-Za-z])[A-Za-z]{{3}}|{_HAN})"
_NO_MONEY = rf"(?![0-9][0-9.,%/(~+\-\u2013\u2014BbKkMmTt \t]*(?:[{_CJK}]|\([A-Za-z]{{2}}\$))"
_NO_PROSE = (r"(?![^{}$\n]*?(?<![\\A-Za-z])(?:[A-Za-z]{3,} +[A-Za-z]{2,}|[A-Za-z]{2,} +[A-Za-z]{3,}))"
             rf"(?!(?:(?!{_WORD})[^{{}}$\n])*{_WORD}[^{{}}$\n]*{_STOP})")
_IN_DOLLARS = r"(?:\\[^\n]|[^$\\\n])"
_IN_DISPLAY = r"(?:\\[^$]|\\?\$(?!\$)|[^$\\\n]|\n(?![ \t]*\n))"
_IN_BRACKETS = r"(?:\\[^()\[\]]|[^\\\n]|\n(?![ \t]*\n))"
_DOLLAR, _DOLLARS, _BRACKET = r"(?<![A-Za-z0-9$\\])\$", r"(?<![$\\])\$\$", r"(?<!\\)\\"
_DISPLAYED = rf"(?![$]|[ \t]*(?:{_STOP}|[）」』]|{_HAN}[^{{}}$\\\n^=]*{_STOP}))"
FORMULA = re.compile(
    rf"{_DOLLARS}{_DISPLAYED}(?=[^$]*[A-Za-z0-9\\^_=]){_IN_DISPLAY}+?\$\$(?!\$)"
    rf"|{_BRACKET}\[{_IN_BRACKETS}+?\\\]|{_BRACKET}\({_IN_BRACKETS}+?\\\)"
    rf"|{_DOLLAR}(?![\s$]){_NO_MONEY}{_NO_PROSE}{_IN_DOLLARS}+(?<!\s)\$(?!(?!(?i:st|nd|rd|th|s)(?![A-Za-z0-9_]))[A-Za-z0-9_])")
FORMULA_PART = re.compile(  # a text a formula may still complete; $…$ and $$…$$ wait for what follows them
    rf"(?<![$\\])\$|{_DOLLARS}(?:{_DISPLAYED}{_IN_DISPLAY}*(?:\\|\${{1,2}})?)?|{_BRACKET}(?:[(\[]{_IN_BRACKETS}*\\?)?"
    rf"|{_DOLLAR}(?:(?![\s$]){_NO_MONEY}{_NO_PROSE}{_IN_DOLLARS}*(?:\\|\$(?i:[snrt]?[tdh]?))?)?")
_FORMULAS = re.compile(rf"`[^`\n]+`|({FORMULA.pattern})|(?:{FORMULA_PART.pattern})\Z")  # group 1: None for one still open
# "$5 [motion:…]" is an amount, "$AAPL [motion:…]" a share: taken for a formula's start, the
# marker would wait for its end and be lost with the reply's.
_AMOUNT = re.compile(r"\$(?:[0-9]|[A-Z]{2,}(?![A-Za-z0-9_^\\$]))")
_MARKED_OR_LITERAL = re.compile(rf"(`[^`\n]+`|(?!{_AMOUNT.pattern})(?:{FORMULA.pattern}))|{_MARKED.pattern}")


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


def sticker_in(text):
    """The name of the sticker a whole answer sends, or None."""
    if "[sticker:" not in text:
        return None
    markers = MarkerStream()
    markers.feed(text)
    markers.close()
    return next((name for _, name in markers.found["sticker"]), None)


def unsounded(text):
    shown = Unsounded()
    return shown.feed(text) + shown.close()


def unfelt(text):
    """What she wrote without what she took the user's words for, which no model reads again."""
    return _FELT.sub("", text)


def unmarked(text):
    """A whole answer as the user reads it: no markers, none cut off at its end, no inline sounds; links stay."""
    parts, code = _FENCE.split(unfelt(text)), ""
    for at, part in enumerate(parts):
        if at % 2:
            code = _code_after(code, part)
        elif not code:
            parts[at] = _MARKED_OR_LITERAL.sub(lambda found: found[1] or "", part)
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
        self._paragraph = ""  # the text returned since its last blank line
        self.found = {name: [] for name in KINDS}  # (its place in the text returned, its value) of each valid marker
        self.elements = self.found["point"]
        self.felt = None  # (kind, strength) of the first [felt:], CHAT for one that is no good; None before it comes
        self.dropped = []

    @property
    def motions(self):
        return [parts for _, parts in self.found["motion"]]

    def feed(self, chunk, final=False):
        lifted = [(self.found[name], len(self.found[name])) for name in ("intent", "emotion")]
        text = self._feed(chunk, final)
        self._returned += len(text)
        self._paragraph = (self._paragraph + text).rpartition("\n\n")[2]
        return (text, *([value for _, value in found[seen:]] for found, seen in lifted))

    def _feed(self, chunk, final):
        data, self._pending = self._pending + chunk, ""
        text = []
        while data:
            start = data.find("[") if len(self._code) < 3 else at.start() if (at := _FELT_AT.search(data)) else -1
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
            head = _FELT_HEAD.match(data)
            if "[" in inner or ticks % 2 or ticks and self._code or (end < 0 and len(data) > limit) or end > limit or head and "\n" in inner:
                if head:
                    self._refuse("felt", "invalid")
                    data = data[head.end():]
                    continue
                text.append("[")
                data = data[1:]
                continue
            if end < 0:
                self._pending = data
                break
            match = _INNER.match(inner)
            after = data[end + 1:]
            close = _target_end(after) if match is None and after.startswith("(") else -1
            link = close > 1 and not any(c.isspace() for c in after[1:close]) and after[:close + 1] not in SOUNDS
            begun = not after or after.startswith("(") and close < 0 and len(after) <= MAX_LINK_TARGET and not any(c.isspace() for c in after)
            if match is None and (data[:end + 1] in SOUNDS or not (link or begun)):
                literal = True
            else:
                literal = False if head else self._literal("".join(text), data, end + 1, match is not None, final)
            if literal is None or not literal and match is None and not link:
                self._pending = data
                break
            if literal:
                text.append(data[:end + 1])
            elif match is None:
                text.append(inner)
                data = after[close + 1:]
                continue
            else:
                kind = KINDS[match[1]]
                if (value := None if head and self._code else kind.read(match[2])) is None:
                    self._refuse(match[1], kind.refusal)
                else:
                    if head:
                        self.felt = self.felt or value
                    self.found[match[1]].append((self._returned + sum(map(len, text)), value))
            data = data[end + 1:]
        return "".join(text)

    def _literal(self, before, data, end, marker, final):
        """Whether the bracket data[:end], after the text before, is in inline code or a formula; None: what follows decides it."""
        if self._code:
            edge = _CODE_EDGE.search(data, end)
            return edge[0] != "\n" if edge else False if final else None
        whole = self._paragraph + before + data
        at = len(whole) - len(data)
        found = next((found for found in _FORMULAS.finditer(whole) if found.start() < at < found.end()), None)
        if found is None or marker and _AMOUNT.match(found[0]):
            return False
        return None if found.end() == len(whole) and not final else found[1] is not None

    def _refuse(self, kind, reason):
        self.dropped.append({"kind": kind, "reason": reason})
        if kind == "felt":
            self.felt = self.felt or CHAT

    def close(self):
        text, intents, emotions = self.feed("", final=True)
        rest, self._pending = self._pending, ""
        if head := _FELT_HEAD.match(rest):
            self._refuse("felt", "cut_off")
            return text + rest[head.end():], intents, emotions
        cut = _CUT.match(rest)
        kind = cut.group(1) if cut else next((k for k in KINDS if len(rest) > 1 and f"[{k}:".startswith(rest)), None)
        if kind:
            self._refuse(kind, "cut_off")
        return text + ("" if kind else rest), intents, emotions
