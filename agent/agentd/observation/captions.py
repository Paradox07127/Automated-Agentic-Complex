"""The words written on a picture that moves, from what a text recognizer reads of it again and again."""

LIKE = 0.7  # share of character pairs two readings of one line have in common, whatever was misread
PART = 0.6  # length of a reading, of the longer one, from which it may be the same whole line
STANDS = 8.0  # seconds a line may stand before it counts as read; subtitles go sooner
AGAIN = 30.0  # seconds after its end in which the same line is no news


def _pairs(text):
    return {text[i:i + 2] for i in range(len(text) - 1)} or {text}


def _same(a, b):
    a, b = sorted(("".join(a.split()), "".join(b.split())), key=len)
    x, y = _pairs(a), _pairs(b)
    return len(a) >= PART * len(b) and (a in b or len(x & y) >= LIKE * len(x))


def _grows(part, whole):
    """A line that is typed out or fades in is read from its start, after a mark misread for a character or two."""
    part, whole = "".join(part.split()), "".join(whole.split())
    return len(part) > 1 and 0 <= whole.find(part) <= 2


class Captions:
    def __init__(self):
        self._standing = []  # [text in its longest reading, first seen, last seen, told]

    def read(self, at, lines):
        """lines: what stands on the picture at `at` seconds. [(first seen, text)] of each line that has now been read whole."""
        last = max((row[2] for row in self._standing), default=at)
        for text in (line.strip() for line in lines):
            if not any(map(str.isalpha, text)):
                continue
            row = next((row for row in self._standing if _same(row[0], text) or not row[3] and row[2] >= last and _grows(row[0], text)), None)
            if row is None:
                self._standing.append([text, at, at, False])
            else:
                row[2] = at
                if not row[3] and len(text) > len(row[0]):
                    row[0] = text
        whole = []
        for row in self._standing:
            if not row[3] and (row[2] < at or at - row[1] >= STANDS):
                row[3] = True
                whole.append((row[1], row[0]))
        self._standing = [row for row in self._standing if at - row[2] < AGAIN]
        return whole
