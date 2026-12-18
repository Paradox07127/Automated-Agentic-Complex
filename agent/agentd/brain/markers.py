"""Streaming parser for inline [intent:x] / [emotion:x] / [point:...] / [motion:text|seconds] markers; only whitelisted values pass (C3).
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
MAX_MOTION_MARKER = 200  # a [motion:...] marker carries an English description
MAX_LINK_TARGET = 300  # longest "(target)" held back as a Markdown link's; a longer one stays text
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


def unsounded(text):
    """text without its inline sounds."""
    return SOUND.sub("", text)


class Unsounded:
    """feed(text) / close() -> the text fed so far without its inline sounds, as the user reads it; a tail that may
    still become one waits for the next piece."""

    def __init__(self):
        self._held = ""

    def feed(self, text):
        text = unsounded(self._held + text)
        cut = next((at for at in range(max(0, len(text) - max(map(len, SOUNDS))), len(text))
                    if any(sound.startswith(text[at:]) for sound in SOUNDS)), len(text))
        self._held = text[cut:]
        return text[:cut]

    def close(self):
        text, self._held = self._held, ""
        return text


class MarkerStream:
    """feed(chunk) / close() -> (text, intents, points, emotions); markers are removed from the text.
    motions: {prompt, seconds} of each valid motion marker fed so far, in order.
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
                close = after.find(")") if after.startswith("(") else -1
                if not after or after.startswith("(") and close < 0 and len(after) <= MAX_LINK_TARGET \
                        and not any(c.isspace() for c in after):
                    self._pending = data  # a link's "(target)" may still come
                    break
                if close > 1 and not any(c.isspace() for c in after[1:close]):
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
        # A control marker the stream cut off is never shown or voiced; other unclosed brackets are her text.
        cut = _CUT.match(text)
        if cut:
            self.dropped.append({"kind": cut.group(1), "reason": "cut_off"})
        return ("" if cut else text), [], [], []

    def _marker(self, name, value, intents, points, emotions, at):
        if name == "intent" and value in INTENTS:
            intents.append(value)
        elif name == "emotion" and value in EMOTIONS:
            emotions.append(value)
        elif name in ("intent", "emotion"):
            self.dropped.append({"kind": name, "reason": "unknown"})
        elif name == "motion":
            motion = _MOTION.match(value)
            if motion and MOTION_SECONDS[0] <= float(motion.group(2)) <= MOTION_SECONDS[1]:
                self.motions.append({"prompt": motion.group(1), "seconds": float(motion.group(2))})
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
