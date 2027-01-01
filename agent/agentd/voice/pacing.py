"""How a Breeze line is grouped and paced: clauses after the first go to the engine as one request, which keeps the
intonation across them, and Cuts gives each clause its share of that audio back."""
from array import array
from bisect import bisect_right
import math
import re

PACE_S = 3.0  # seconds of audio still to play below which the next group is requested
GROUP_S = 20.0  # estimated seconds of speech a group stays under (one clause alone may exceed it)
# Seconds of silence after a group's last clause by its last mark: in one request the engine pauses about 0.2-0.5 s
# at a comma and 0.5-1.1 s at a sentence end, while a request's own edges hold only 0.06-0.24 s.
PAUSES = {"，": 0.15, ",": 0.15, "、": 0.15, "…": 0.5}
SENTENCE_PAUSE = 0.4  # 。！？!?.
OTHER_PAUSE = 0.25  # ；：;: and a clause without a mark
TRAILING = "」』”’）)\"' \n\t"
FRAME_S = 0.01
QUIET = 328  # frame RMS below -40 dBFS of full scale counts as silence; in a request whose loudest frame is less than
SOFTER = 10  # times that, what is this many times softer than that frame does,
FAINT = 33  # and anything below -60 dBFS
GAP_FRAMES = 4  # a silent run this long is a pause a clause may end in
LONGEST_FRAMES = 80  # Breeze stops for up to 1.6 s after a sentence: what a silent run has beyond this is left out
MARK_FRAMES = 12  # a silent run this long may be the pause at a mark; the stop before a consonant is shorter
UNPAUSED = 0.4  # how much less likely a clause's end is for each mark inside the clause that had no pause yet
INNER_MARK = re.compile(r"(?:[，、；：。！？…—\n]|[,;:.!?](?=\s))\W*(?=\w)")
EARLIEST = 0.5  # no clause sounds shorter than this times its estimate
PACE = 0.8  # seconds a voice sounds for a second of sounding(), until it was heard
OFF_PACE = 1.4  # times longer or shorter than at her usual pace from which a request likely lost words or ran on
SPARE_S = 0.4  # seconds of audio to have still to play when the engine's next audio comes


def pause_s(text):
    """Seconds of silence after a group's last clause."""
    mark = text.rstrip(TRAILING)[-1:]
    if mark in PAUSES:
        return PAUSES[mark]
    return SENTENCE_PAUSE if mark and mark in "。！？!?." else OTHER_PAUSE


def sounding(text):
    """About how many seconds text sounds, without the pauses at its marks; never 0."""
    return max(0.07, sum(0.07 if char.isascii() and char.isalpha() else 0.2 for char in text if char.isalnum()))


def inner_marks(text):
    """How many marks inside text she is likely to pause at; the one that ends it is not counted."""
    return len(INNER_MARK.findall(text))


class Cuts:
    """Splits one request's PCM (s16le mono) among its clauses, sizes being the sounding() and marks the inner_marks() of
    each. The engine pauses at commas as long as at sentence ends, so the boundaries are the pauses that together suit
    every clause best, which is known once the request's audio is over; until then only audio certain to be the current
    clause's is given out."""

    def __init__(self, sizes, marks, rate, pace):
        """pace: seconds the voice sounds for a second of sizes, until the request's own is known."""
        self.sizes, self.marks, self.frame, self.pace = sizes, marks, max(1, round(rate * FRAME_S)), pace / FRAME_S
        self.held = array("h")  # samples from `given` on, not yet given out
        self.given = 0
        self.index = 0  # the clause now receiving audio
        self.begun = False  # it was given audio
        self.start = 0  # the frame its audio begins at, past the pause before it
        self.powers = []  # the mean square of each frame
        self.silence = FAINT ** 2  # the power below which a frame is silent, by the loudest so far
        self.sounded = [0]  # frames that are not silent before each frame
        self.pauses = []  # [first frame, frame past the last] of each silent run, the running one too

    def feed(self, pcm, need=0.0):
        """[(clause index, pcm)] this audio completes, in order. need: seconds of audio to give out now if at hand, with
        boundaries placed by what was heard so far."""
        self.held.frombytes(pcm)
        while (at := len(self.powers)) < (self.given + len(self.held)) // self.frame:
            begin = at * self.frame - self.given
            power = sum(s * s for s in self.held[begin:begin + self.frame]) / self.frame
            silence = min(QUIET ** 2, max(self.silence, power / SOFTER ** 2))
            if silence > self.silence:
                self.silence, self.sounded, self.pauses = silence, [0], []
                for before in self.powers:
                    self._hear(before)
            if power < silence and self.pauses and self.pauses[-1][1] == at and at - self.pauses[-1][0] >= LONGEST_FRAMES:
                del self.held[begin:begin + self.frame]
                continue
            self.powers.append(power)
            self._hear(power)
        out, due = [], self.given + need * self.frame / FRAME_S
        if self.index < len(self.sizes) - 1:
            sure = self.sounded[self.start] + EARLIEST * self.pace * self.sizes[self.index]
            self._give(out, bisect_right(self.sounded, sure) - 1)
        while self.index < len(self.sizes) - 1 and self.given < due:
            # A voice further from its usual pace is less likely, but may suit what was heard better.
            pause = max((self._boundary(self.pace * drift, False, 2 * abs(math.log(drift)))
                         for drift in (0.7, 0.8, 0.9, 1.0, 1.1, 1.25, 1.4)), key=lambda way: way[0])[1]
            until = len(self.sounded) - 1 if pause is None else pause[1]
            if until * self.frame > self.given:  # no more than is needed: what comes may place the boundary better
                self._give(out, min(until, math.ceil(due / self.frame)))
            elif pause is None:
                break
            else:
                self._next(out, pause)
        if self.index == len(self.sizes) - 1:
            self._give(out, len(self.sounded) - 1)  # whole frames, as the next feed counts on from them
        return out

    def _hear(self, power):
        """Counts the next frame as sound or silence."""
        at, loud = len(self.sounded) - 1, power >= self.silence
        self.sounded.append(self.sounded[-1] + loud)
        if not loud and self.pauses and self.pauses[-1][1] == at:
            self.pauses[-1][1] += 1
        elif not loud:
            self.pauses.append([at, at + 1])

    def end(self):
        """The rest, once the request's audio is over; a clause no audio is left for gets a moment of silence."""
        out = []
        while self.index < len(self.sizes) - 1:
            pace = (self.sounded[-1] - self.sounded[self.start]) / sum(self.sizes[self.index:])
            pause = self._boundary(pace, True)[1]
            if pause is None:
                break
            self._next(out, pause)
        self._give(out, None)
        return out + [(index, bytes(2 * self.frame)) for index in range(self.index + self.begun, len(self.sizes))]

    def kept(self):
        """Seconds the audio fed so far plays, without the silence left out."""
        return (self.given + len(self.held)) * FRAME_S / self.frame

    def heard_pace(self):
        """The pace of the whole request."""
        return self.sounded[-1] * FRAME_S / sum(self.sizes)

    def _boundary(self, pace, over, against=0.0):
        """(how well the audio suits the clauses, less against; the pause the current one ends in, None when it goes on to
        the end of the audio). pace: frames a second of sizes sounds; over: the audio is all there."""
        pauses = [p for p in self.pauses if p[1] - p[0] >= GAP_FRAMES and self.sounded[p[0]] > self.sounded[self.start]]
        sizes, marks, whole = self.sizes[self.index:], self.marks[self.index:], self.sounded[-1]
        heard = [0]  # pauses long enough for a mark before each of pauses
        for begin, end in pauses:
            heard.append(heard[-1] + (end - begin >= MARK_FRAMES))

        def off(size, begin, end):  # how far a clause of size is from sounding from frame count begin to end
            return math.log(max(1, end - begin) / (size * pace))

        def unpaused(clause, at, n):  # marks of a clause between pauses at and n that no pause between them suits
            return UNPAUSED * max(0, marks[clause] - heard[n] + heard[0 if at is None else at + 1])

        ways = {None: (0.0, None)}  # the last pause used -> (score, the first one used) of the best way there
        best = (-math.inf, None)
        for clause, size in enumerate(sizes):
            following = {}
            for at, (score, first) in ways.items():
                begin = self.sounded[self.start if at is None else pauses[at][0]]
                if not over:
                    best = max(best, (score - max(0.0, off(size, begin, whole)), first), key=lambda way: way[0])
                elif clause == len(sizes) - 1:
                    fit = score - abs(off(size, begin, whole)) - unpaused(clause, at, len(pauses))
                    best = max(best, (fit, first), key=lambda way: way[0])
                for n in range(0 if at is None else at + 1, len(pauses)):
                    length = pauses[n][1] - pauses[n][0]
                    gone = off(size, begin, self.sounded[pauses[n][0]])
                    way = score - abs(gone) * (1 if over else 2) + 0.5 * math.log(length / 12) - unpaused(clause, at, n)
                    if n not in following or way > following[n][0]:
                        following[n] = way, n if first is None else first
            ways = following
        return best[0] - against, None if best[1] is None else pauses[best[1]]

    def _next(self, out, pause):
        """The current clause ends in pause, up to 60 ms into it."""
        self._give(out, min(pause[0] + 6, (pause[0] + pause[1]) // 2 + 1))
        if not self.begun:  # its audio was given to the clause before
            out.append((self.index, bytes(2 * self.frame)))
        self.index, self.start, self.begun = self.index + 1, pause[1], False

    def _give(self, out, frame):
        """Gives the held samples before frame to the current clause, all of them for None."""
        count = len(self.held) if frame is None else frame * self.frame - self.given
        if count > 0:
            out.append((self.index, self.held[:count].tobytes()))
            self.begun = True
            del self.held[:count]
            self.given += count
