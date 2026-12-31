"""The words written on a picture that moves, from what a text recognizer reads of it again and again."""

LIKE = 0.7  # share of character pairs two readings of one line have in common, whatever was misread
PART = 0.6  # length of a reading, of the longer one, from which it may be the same whole line
NAME = 16  # characters a line may have at most to go before the one under it, as a speaker's name
STANDS = 8.0  # seconds a line may stand before it counts as read; subtitles go sooner
AGAIN = 30.0  # seconds after its end in which the same line is no news


def _pairs(text):
    return {text[i:i + 2] for i in range(len(text) - 1)} or {text}


def _same(a, b):
    a, b = sorted(("".join(a.split()), "".join(b.split())), key=len)
    x, y = _pairs(a), _pairs(b)
    return len(a) >= PART * len(b) and (a in b or len(x & y) >= LIKE * len(x))


def _letters(text):
    return "".join(filter(str.isalnum, text)).casefold()


def _grows(part, whole):
    """A line that is typed out or fades in is read from its start, after a mark misread for a character or two."""
    part, whole = "".join(part.split()), "".join(whole.split())
    return len(part) > 1 and 0 <= whole.find(part) <= 2


class Captions:
    def __init__(self):
        self._standing = []  # [text in its longest reading, first seen, last seen, told, the row above it or None, letters of each reading]
        self._read_at = 0

    def read(self, at, lines):
        """lines: what stands on the picture at `at` seconds, from the top. [(first seen, text)] of each line that has now been read whole; a
        name above it that stands on, or was told before, goes with it."""
        above, last, self._read_at = None, self._read_at, at
        # each stands for one line of this picture at most; a line that is gone comes back in the same letters, one that stands may be misread
        before = [row for row in self._standing if at - row[2] < AGAIN]
        tests = (lambda row, text: _letters(text) in row[5], lambda row, text: row[2] >= last and _same(row[0], text),
                 lambda row, text: not row[3] and _grows(row[0], text))
        for text in (line.strip() for line in lines):
            if not any(map(str.isalpha, text)):
                continue
            found = next((k for test in tests for k, row in enumerate(before) if test(row, text)), None)
            if found is None:
                row = [text, at, at, False, above, {_letters(text)}]
                self._standing.append(row)
            else:
                row = before.pop(found)
                row[2] = at
                row[5].add(_letters(text))
                if not row[3] and len(text) > len(row[0]):
                    row[0] = text
            above = row
        return self._whole(at)

    def stay(self, at):
        """The picture has not moved since it was last read, so what stood on it stands on. As read()."""
        for row in self._standing:
            if row[2] >= self._read_at:
                row[2] = at
        self._read_at = at
        return self._whole(at)

    def _whole(self, at):
        read = [row for row in self._standing if not row[3] and (row[2] < at or at - row[1] >= STANDS)]
        whole = []
        for row in read:
            above, row[4], row[3] = row[4], None, True
            if above is not None and len(above[0]) <= NAME and not any(above is other for other in read):
                above[3] = True
                whole.append((row[1], f"{above[0]}: {row[0]}"))
            else:
                whole.append((row[1], row[0]))
        self._standing = [row for row in self._standing if at - row[2] < AGAIN]
        return whole
