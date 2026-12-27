"""Streaming parser for inline [intent:x] / [emotion:x] / [point:#n] / [motion:text|seconds > ...] markers (C3)."""
import re

# C1 intent enum.
INTENTS = {"none", "idle", "listen", "think", "greet", "acknowledge", "explain",
           "offer", "uncertain", "reassure", "celebrate", "apologize"}
# shared with the renderer's face
EMOTIONS = {"happy", "sad", "angry", "surprised", "afraid", "shy", "worried", "puzzled", "serious", "confident",
            "sulky", "disdain", "hurt", "sleepy", "calm"}
# Longest bracket run treated as a possible marker; longer ones are plain text.
MAX_MARKER = 64
MOTION_PARTS, MOTION_TOTAL = 3, 10  # motions of one marker and the seconds they may last together
MAX_MOTION_MARKER = 200 * MOTION_PARTS  # a [motion:...] marker carries an English description of each
MAX_LINK_TARGET = 300  # longest "(target)" held back as a Markdown link's; a longer one stays text
_KINDS = ("intent", "emotion", "motion", "point")
_MARKER = re.compile(r"^(intent|emotion|motion|point):(.*)$")
_CUT = re.compile(r"\[(intent|emotion|motion|point):[^\]]*$")
# A marker of a whole answer: in one line, closed or cut off by the answer's end, and no longer than MarkerStream takes.
_MARKED = re.compile(rf"(?:\[motion:(?=[^\[\]\n]{{0,{MAX_MOTION_MARKER - 8}}}(?:\]|\Z))|(?=\[[^\[\]\n]{{0,{MAX_MARKER - 1}}}(?:\]|\Z))"
                     r"\[(?:intent|emotion|point):)[^\[\]\n]*(?:\]|\Z)")
_FENCE = re.compile(r"(`{3,})")
_CODE_EDGE = re.compile(r"`+|\n")
_HALF = re.compile(r"\[(?:" + "|".join(kind[:n] for kind in _KINDS for n in range(1, len(kind) + 1)) + r")\Z")
_ELEMENT = re.compile(r"^#(\d{1,4})$")
MOTION_TEXT = re.compile(r"[^\[\]|>\n]{1,160}")  # an act in words, or the name of one of her motions
_MOTION = re.compile(rf"^({MOTION_TEXT.pattern})\|(\d+(?:\.\d+)?)$")
MOTION_SECONDS = (1, 6)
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
        self.motions = []  # the [(prompt, seconds)] of each valid motion marker, in order
        self.dropped = []
        self.elements = []

    def feed(self, chunk):
        out = self._feed(chunk)
        self._returned += len(out[0])
        return out

    def _feed(self, chunk):
        data, self._pending = self._pending + chunk, ""
        text, intents, emotions = [], [], []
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
            limit = MAX_MOTION_MARKER if data.startswith("[motion:") else MAX_MARKER
            ticks = inner.count("`") if end > 0 else 0
            if "[" in inner or ticks % 2 or ticks and self._code or (end < 0 and len(data) > limit) or end > limit:
                text.append("[")
                data = data[1:]
                continue
            if end < 0:
                self._pending = data
                break
            match = _MARKER.match(inner)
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
                self._marker(match.group(1), match.group(2), intents, emotions,
                             self._returned + sum(map(len, text)))
            data = data[end + 1:]
        return "".join(text), intents, emotions

    def close(self):
        text, self._pending = self._pending, ""
        cut = _CUT.match(text)
        kind = cut.group(1) if cut else next((k for k in _KINDS if len(text) > 1 and f"[{k}:".startswith(text)), None)
        if kind:
            self.dropped.append({"kind": kind, "reason": "cut_off"})
        return ("" if kind else text), [], []

    def _marker(self, name, value, intents, emotions, at):
        if name == "intent" and value in INTENTS:
            intents.append(value)
        elif name == "emotion" and value in EMOTIONS:
            emotions.append(value)
        elif name in ("intent", "emotion"):
            self.dropped.append({"kind": name, "reason": "unknown"})
        elif name == "motion":
            parts = [_MOTION.match(part.strip()) for part in value.split(">")]
            found = [(part.group(1).strip(), float(part.group(2))) for part in parts if part]
            if len(found) == len(parts) <= MOTION_PARTS and sum(s for _, s in found) <= MOTION_TOTAL \
                    and all(MOTION_SECONDS[0] <= s <= MOTION_SECONDS[1] for _, s in found):
                self.motions.append(found)
            else:
                self.dropped.append({"kind": name, "reason": "invalid"})
        elif name == "point":
            element = _ELEMENT.match(value)
            if element:
                self.elements.append((at, element.group(1)))
            else:
                self.dropped.append({"kind": name, "reason": "invalid"})
