"""Cuts a streamed model reply into clauses, one TTS request each (a Breeze voice may group them)."""
from bisect import bisect_right
import re

from brain.markers import FORMULA, FORMULA_PART, SOUND, SOUNDS
from voice.spoken import FACE

CLOSERS = "」』”’）)"
PUNCT = "。！？!?…" + "，、；：,;:" + CLOSERS  # sentence ends, clause pauses, closers; a clause keeps its punctuation
QUOTES = "\"'"  # straight quotes: closers after a sentence end only, as elsewhere they may open a quote
# A shorter clause joins the next: zh (under about 0.8 s of audio leaves a gap); ja (a 1-4 kana clause alone
# leaves at most 0.07 s); en (about 0.8 s of letters). Counted in letters, digits, Han and kana; for ja
# a kanji counts as one kana.
MIN_CLAUSE = {"zh": 5, "zh-Hans": 5, "ja": 4, "en": 12}
# A sentence end, with the closers fed along with it, is a boundary at once, whatever follows goes to the next
# clause; a full stop is one with the space after it, unless it ends a decimal (1.2.); a run of pauses (and …)
# is one once a character other than punctuation or space follows it. A , or : between digits (1,024, 3:30) is none, nor
# is a 、 after one (1、2、3, and the mark of a list).
_CLOSER = f"[{CLOSERS}]"
_PAUSE = r"(?:[，；：;]|(?<![0-9])[,:、]|[,:](?![0-9]))"
_SENTENCE_END = rf"[。！？!?][{CLOSERS}{QUOTES}]*|(?<![0-9]\.[0-9])\.[{CLOSERS}{QUOTES}]*\s+"
_BOUNDARY = re.compile(_SENTENCE_END + rf"|(?:…|{_PAUSE})[…，、；：,;:{CLOSERS}\s]*(?=[^{PUNCT}\s])")
# For Breeze: clause 0 may end at its first pause once long enough (FIRST_CLAUSE_CJK / FIRST_CLAUSE_NON_CJK), to cut
# time-to-first-audio, and once enough of its sentence for a clause has come after it, as Breeze adds stray sounds to a
# request of a word or two; any clause ends at a sentence end, where the emotion changes, and, once longer than LONGEST
# characters, at its last pause before LONGEST, else at its first pause after it; a pause keeps the closers after it.
_SENTENCE = re.compile(_SENTENCE_END)
_PAUSE_END = re.compile(rf"{_PAUSE}{_CLOSER}*(?!{_CLOSER}|$)")
_FIRST_PAUSE_END = re.compile(rf"(?:{_PAUSE}|—+(?![0-9])){_CLOSER}*(?!—|{_CLOSER}|$)")
FIRST_CLAUSE_CJK = 8
FIRST_CLAUSE_NON_CJK = 18
LONGEST = 60
# Markdown that is shown but not spoken: a bare address runs to a space or a Chinese punctuation mark, or to the kana
# or Han characters after its last / ? # & = or %; a link's address may hold parentheses in pairs.
_NOT_URL = r"\s\u3000-\u303f！？，；：（）“”‘’…"
_URL = re.compile(rf"https?://(?:[^{_NOT_URL}]*[/?#&=%])?[^{_NOT_URL}\u3040-\u9fff]*")
_URL_PART = re.compile(rf"https?://[^{_NOT_URL}]*")  # where a fed address may still go on
_TARGET = r"\((?:[^()\n]|\([^()\n]*\))*"
_LINK = re.compile(rf"\[([^\[\]\n]*)\]{_TARGET}\)")
_LINK_PART = re.compile(rf"\[[^\[\]\n]*(?:\](?:{_TARGET}(?:\([^()\n]*)?)?)?")  # a fed text a link may still complete
_LEAD = re.compile(r"[ \t]*(?:#{1,6}|[-*]|\d+\.)[ \t]+")  # a heading or list mark at a line's start
_LEAD_PART = re.compile(r"[ \t]*(?:#{1,6}|[-*]|\d+\.?)?")
_PLAIN = re.compile(r"[^`*_\[(h\n$\\]+")


def _sounded(char):
    return char.isalnum() or char in "★☆"  # the symbols that spoken.py says alone


def _cjk(char):
    return "\u3040" <= char <= "\u9fff" and char.isalpha()  # kana or Han, not a CJK symbol


def _blank(char):
    return not char or char.isspace()


def _alnum(char):
    return char.isascii() and char.isalnum()


class Clause(str):
    """A clause to voice; end: the offset in the fed text just past the last character it voices."""
    end = 0


class ClauseSplitter:
    def __init__(self, language, breeze=False, sounds=False, quick=True):
        """breeze: clauses for a Breeze voice; sounds: inline sounds stay in the clauses, else they go; quick: a Breeze
        voice's first clause may end at a pause."""
        self.shortest = MIN_CLAUSE[language]
        self._breeze = breeze
        self._sounds = sounds
        self._emotion = None  # the latest emotion fed
        self._changes = []  # breeze: offsets in the fed text where the emotion changes, not yet cut at
        self._raw = ""  # fed, not yet known to be spoken or not
        self._fed = 0  # offset of _raw in the fed text
        self._before = ""  # the fed character just before _raw
        self._line = True  # _raw starts a line
        self._fence = 0  # backticks in the opening fence
        self._opening = False  # still on the line that opened it, where it may close as well
        self._code = False  # inside `inline code`
        self._text = ""  # spoken, not given out yet
        self._ends = []  # for each character of _text, the offset in the fed text just past it
        # For each character of _text, (sounded characters, kana and Han) of the spoken text up to and with it, and
        # those counts before _text.
        self._counts = []
        self._counted = self._cut_at = (0, 0)
        self._first = quick  # the next clause may end at its first pause

    def feed(self, text, emotions=()):
        """Clauses this piece of the reply completes; emotions: (offset in text, emotion) of each emotion marker taken
        out of it, in order."""
        for at, emotion in emotions:
            if self._breeze and emotion != self._emotion:
                self._changes.append(self._fed + len(self._raw) + at)
            self._emotion = emotion
        self._raw += text
        self._clean(final=False)
        return self._cut()

    def close(self):
        """What is left once the reply is over, however short."""
        self._clean(final=True)
        out = self._cut()
        # Spaces, marks, emoji or a face: they belong to the clause before, as a request of their own is said as a noise.
        if not any(map(_sounded, FACE.sub("", self._text))):
            return out
        return out + [self._take(len(self._text))]

    def _clean(self, final):
        """Moves the fed text into _text without the Markdown that is not spoken, holding back what more text
        could still make Markdown; final: no more text comes."""
        raw, i = self._raw, 0
        while i < len(raw):
            rest = raw[i:]
            run = len(rest) - len(rest.lstrip("`"))
            if self._fence:
                if self._line:
                    line = rest.lstrip(" \t")
                    ticks = len(line) - len(line.lstrip("`"))
                    if ticks == len(line) and not final:
                        break
                    if ticks >= self._fence:
                        i += len(rest) - len(line) + ticks
                        self._fence, self._line = 0, False
                        continue
                newline = raw.find("\n", i)
                end = len(raw) if newline < 0 else newline
                if self._opening and (close := raw.find("`" * self._fence, i, end)) >= 0:
                    i, self._fence, self._line = close + self._fence, 0, False
                    continue
                if newline < 0:  # a closing run may be cut between this piece and the next
                    held = 0 if final or not self._opening else min(len(rest) - len(rest.rstrip("`")), self._fence - 1)
                    i, self._line = end - held, False
                    break
                i, self._line, self._opening = newline + 1, True, False
            elif run:
                if run == len(rest) and not final:
                    break
                if run >= 3:
                    self._fence, self._opening = run, True
                else:
                    self._code = not self._code
                i, self._line = i + run, False
            elif self._code:
                stop = rest.find("`")
                stop = len(rest) if stop < 0 else stop
                sound = SOUND.search(rest, 0, stop)
                if sound:  # a sound tag in code is the words it holds, inline sounds on or off
                    self._emit(i, i + sound.start())
                    self._emit(i + sound.start() + 1, i + sound.end() - 1)
                    i += sound.end()
                    continue
                if stop == len(rest) and not final:  # the start of a sound tag waits for the rest of it
                    stop = next((at for at in range(max(0, stop - max(map(len, SOUNDS))), stop)
                                 if any(tag.startswith(rest[at:]) for tag in SOUNDS)), stop)
                    self._emit(i, i + stop)
                    i += stop
                    break
                self._emit(i, i + stop)
                i += stop
            elif self._line:
                if rest.lstrip(" \t").startswith("|"):  # a table row, its separator row too
                    newline = rest.find("\n")
                    if newline < 0 and not final:
                        break
                    row = rest[:newline + 1] if newline >= 0 else rest
                    if len(row.strip()) > 1 and row.strip().endswith("|"):
                        i += len(row)
                        continue
                else:
                    lead = _LEAD.match(rest)
                    if lead is None and not final and _LEAD_PART.fullmatch(rest):
                        break
                    i += lead.end() if lead else 0
                self._line = False
            elif rest[0] in "*_":
                run = len(rest) - len(rest.lstrip(rest[0]))
                if run == len(rest) and not final:
                    break
                before, after = raw[i - 1] if i else self._before, rest[run:run + 1]
                # Kept between two ASCII letters or digits (snake_case) or two spaces (2 * 3): not emphasis.
                if _alnum(before) and _alnum(after) or _blank(before) and _blank(after):
                    self._emit(i, i + run)
                i += run
            elif rest[0] == "[":
                sound = SOUND.match(rest)
                link = None if sound else _LINK.match(rest)
                if link and SOUND.fullmatch(rest, link.end(1) + 1, link.end()):
                    link = None  # an inline sound is never a link's label or target
                if link is None and sound is None and not final and _LINK_PART.fullmatch(rest):
                    break
                if link:
                    self._emit(i + 1, i + 1 + len(link.group(1)))
                elif sound:
                    self._sound(i, i + sound.end())
                else:
                    self._emit(i, i + 1)
                i += link.end() if link else sound.end() if sound else 1
            elif rest[0] == "(":
                sound = SOUND.match(rest)
                if sound is None and not final and any(tag.startswith(rest) for tag in SOUNDS):
                    break
                if sound:
                    self._sound(i, i + sound.end())
                else:
                    self._emit(i, i + 1)
                i += sound.end() if sound else 1
            elif rest[0] == "h":
                url = _URL.match(rest)
                if not final and (url and _URL_PART.match(rest).end() == len(rest)
                                  or url is None and ("https://".startswith(rest) or "http://".startswith(rest))):
                    break
                if url is None:
                    self._emit(i, i + 1)
                i += url.end() if url else 1
            elif rest[0] in "$\\":
                fed, at = self._before + raw, len(self._before) + i
                if not final and FORMULA_PART.fullmatch(fed, at):
                    break
                formula = FORMULA.match(fed, at)
                if formula is None and not (rest.startswith("\\$") and fed[at - 1:at] != "\\"):  # \$ is a dollar sign
                    self._emit(i, i + 1)
                i += len(formula[0]) if formula else 1
            elif rest[0] == "\n":
                self._emit(i, i + 1)
                i, self._line = i + 1, True
            else:
                plain = _PLAIN.match(rest).end()
                self._emit(i, i + plain)
                i += plain
        if i:
            self._before = raw[i - 1]
        self._raw, self._fed = raw[i:], self._fed + i

    def _emit(self, start, stop):
        """_raw[start:stop] is spoken."""
        self._text += self._raw[start:stop]
        self._ends += range(self._fed + start + 1, self._fed + stop + 1)
        sounded, cjk = self._counted
        for char in self._raw[start:stop]:
            sounded, cjk = sounded + _sounded(char), cjk + _cjk(char)
            self._counts.append((sounded, cjk))
        self._counted = sounded, cjk

    def _sound(self, start, stop):
        """_raw[start:stop] is an inline sound."""
        if self._sounds:
            self._emit(start, stop)

    def _count(self, end):
        """(sounded characters, kana and Han) of _text[:end]."""
        if not end:
            return 0, 0
        (sounded, cjk), (cut_sounded, cut_cjk) = self._counts[end - 1], self._cut_at
        return sounded - cut_sounded, cjk - cut_cjk

    def _long_enough(self, end, first=False):
        """Whether _text[:end] is long enough for a clause; first: for clause 0's fast cut at a pause."""
        sounded, cjk = self._count(end)
        if first:
            return sounded >= (FIRST_CLAUSE_CJK if cjk else FIRST_CLAUSE_NON_CJK)
        return sounded >= (min(self.shortest, MIN_CLAUSE["zh"]) if cjk else self.shortest)

    def _cut(self):
        out = []
        while True:
            end = self._breeze_end() if self._breeze else self._end(_BOUNDARY)
            if end is None:
                break
            out.append(self._take(end))
        return out

    def _end(self, boundary):
        """The end of the first clause in _text that boundary ends and that is long enough; None: none yet."""
        return next((m.end() for m in boundary.finditer(self._text) if self._long_enough(m.end())), None)

    def _breeze_end(self):
        sentence = self._end(_SENTENCE)
        ends = [sentence]
        # A change whose place is cleaned: the clause before it ends there, before an inline sound it falls in.
        while self._changes and self._changes[0] <= self._fed:
            at = bisect_right(self._ends, self._changes[0])
            at = next((m.start() for m in SOUND.finditer(self._text) if m.start() < at < m.end()), at)
            if self._count(at)[0]:
                ends.append(at)
                break
            self._changes.pop(0)
        if self._first:
            come = self._count(sentence or len(self._text))[0]
            ends.append(next((m.end() for m in _FIRST_PAUSE_END.finditer(self._text) if self._long_enough(m.end(), first=True)
                              and come - self._count(m.end())[0] >= self.shortest), None))
        if len(self._text) > LONGEST:
            pauses = [m.end() for m in _PAUSE_END.finditer(self._text) if self._long_enough(m.end())]
            early = [end for end in pauses if end <= LONGEST]
            ends += early[-1:] or pauses[:1]
        return min((end for end in ends if end is not None), default=None)

    def _take(self, end):
        clause = Clause(self._text[:end])
        clause.end = self._ends[end - 1]
        self._cut_at = self._counts[end - 1]
        self._text, self._ends, self._counts = self._text[end:], self._ends[end:], self._counts[end:]
        self._first = False
        return clause
