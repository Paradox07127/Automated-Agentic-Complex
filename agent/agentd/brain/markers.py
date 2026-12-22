"""Streaming parser for inline [intent:x] / [emotion:x] / [point:...] / [motion:text|seconds] markers; only whitelisted values pass (C3).
A motion marker may hold up to MOTION_PARTS motions done in a row: [motion:text|seconds > text|seconds].
A Markdown link [label](target) passes as its label."""
import re

# C1 intent enum.
INTENTS = {"none", "idle", "listen", "think", "greet", "acknowledge", "explain",
           "offer", "uncertain", "reassure", "celebrate", "apologize"}
# The feeling of a line, shared with the renderer's face.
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
_XY = re.compile(r"^(-?\d+),(-?\d+)$")
_ELEMENT = re.compile(r"^#(\d{1,4})$")  # a line number of the window's control tree in this turn's context
_WINDOW = re.compile(r"^[A-Za-z0-9_-]+$")
_MOTION = re.compile(r"^([ -~]{3,160})\|(\d+(?:\.\d+)?)$")  # printable ASCII text, then seconds
MOTION_SECONDS = (1, 6)
# Inline sounds: a voice that makes them reads each as that sound; nobody reads them. Other bracketed text is text.
SOUNDS = ("[笑]", "[叹气]", "[咳嗽]", "[清嗓子]", "(laugh)", "(sigh)", "(cough)", "(clears throat)")
SOUND = re.compile("|".join(map(re.escape, SOUNDS)))


def _target_end(after):
    """Index of the ")" closing the "(" that after starts with, past nested pairs and backslash escapes; -1 while open."""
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


def unsounded(text):
    """text without its inline sounds; one inside code stays."""
    shown = Unsounded()
    return shown.feed(text) + shown.close()


class Unsounded:
    """feed(text) / close() -> the text fed so far without its inline sounds, as the user reads it; one inside `code`
    or a ``` block stays. A tail that may still become a sound or a longer run of backticks waits for the next piece."""

    def __init__(self):
        self._held = ""
        self._code = ""  # the code the text is in: "" none, "`" inline, "```" a block

    def feed(self, text):
        data, self._held, out = self._held + text, "", []
        while data:
            tick = data.find("`")
            part, data = (data, "") if tick < 0 else (data[:tick], data[tick:])
            if not self._code:
                part = SOUND.sub("", part)
                if not data:
                    cut = next((at for at in range(max(0, len(part) - max(map(len, SOUNDS))), len(part))
                                if any(sound.startswith(part[at:]) for sound in SOUNDS)), len(part))
                    part, self._held = part[:cut], part[cut:]
            out.append(part)
            run = len(data) - len(data.lstrip("`"))
            if data and run == len(data):
                self._held = data
                break
            if run:
                block = run >= 3
                if self._code == "```":
                    self._code = "" if block else "```"
                else:
                    self._code = "```" if block else "" if self._code else "`"
                out.append(data[:run])
                data = data[run:]
        return "".join(out)

    def close(self):
        text, self._held = self._held, ""
        return text


class MarkerStream:
    """feed(chunk) / close() -> (text, intents, points, emotions); markers are removed from the text.
    motions: the [(prompt, seconds)] of each valid motion marker fed so far, in order.
    dropped: {kind, reason} of each control marker dropped so far, in order; reason is unknown, invalid or cut_off.
    elements: (offset in all the text returned so far, element id) of each [point:#n] marker, in order."""

    def __init__(self):
        self._pending = ""
        self._returned = 0  # characters of text returned so far
        self.motions = []
        self.dropped = []
        self.elements = []

    def feed(self, chunk):
        out = self._feed(chunk)
        self._returned += len(out[0])
        return out

    def _feed(self, chunk):
        data, self._pending = self._pending + chunk, ""
        text, intents, points, emotions = [], [], [], []
        while data:
            start = data.find("[")
            if start < 0:
                text.append(data)
                break
            text.append(data[:start])
            data = data[start:]
            end = data.find("]")
            inner = data[1:end] if end > 0 else data[1:]
            limit = MAX_MOTION_MARKER if data.startswith("[motion:") else MAX_MARKER
            if "[" in inner or (end < 0 and len(data) > limit) or end > limit:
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
                linkable = data[:end + 1] not in SOUNDS  # an inline sound is never a link's label or target
                if linkable and (not after or after.startswith("(") and close < 0 and len(after) <= MAX_LINK_TARGET
                                 and not any(c.isspace() for c in after)):
                    self._pending = data  # a link's "(target)" may still come
                    break
                if linkable and close > 1 and not any(c.isspace() for c in after[1:close]) \
                        and after[:close + 1] not in SOUNDS:
                    text.append(inner)  # a Markdown link: its label only, as it is shown and voiced
                    data = after[close + 1:]
                    continue
                text.append(data[:end + 1])
            else:
                self._marker(match.group(1), match.group(2), intents, points, emotions,
                             self._returned + sum(map(len, text)))
            data = data[end + 1:]
        return "".join(text), intents, points, emotions

    def close(self):
        text, self._pending = self._pending, ""
        # A control marker the stream cut off, in its name too, is never shown or voiced; other unclosed brackets are
        # her text.
        cut = _CUT.match(text)
        kind = cut.group(1) if cut else next((k for k in _KINDS if len(text) > 1 and f"[{k}:".startswith(text)), None)
        if kind:
            self.dropped.append({"kind": kind, "reason": "cut_off"})
        return ("" if kind else text), [], [], []

    def _marker(self, name, value, intents, points, emotions, at):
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
            xy = _XY.match(value)
            element = _ELEMENT.match(value)
            if xy:
                points.append({"x": int(xy.group(1)), "y": int(xy.group(2))})
            elif element:
                points.append({"element": element.group(1)})
                self.elements.append((at, element.group(1)))
            elif _WINDOW.match(value):
                points.append({"window": value})
            else:
                self.dropped.append({"kind": name, "reason": "invalid"})
