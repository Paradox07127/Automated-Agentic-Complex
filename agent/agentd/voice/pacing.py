"""How a Breeze line is grouped and paced: clauses after the first wait until the audio still to play runs short, then
the queued ones go to the engine as one request, which keeps the intonation across them; Cuts gives each clause its
share of that audio back, cut in a pause, and PAUSES is the silence a group's last clause ends with."""
from array import array

PACE_S = 3.0  # seconds of audio still to play below which the next group is requested
GROUP_S = 20.0  # estimated seconds of speech a group stays under (one clause alone may exceed it)
# Seconds of silence after a group's last clause by its last mark: in one request the engine pauses about 0.2-0.5 s
# at a comma and 0.5-1.1 s at a sentence end, while a request's own edges hold only 0.06-0.24 s.
PAUSES = {"，": 0.15, ",": 0.15, "、": 0.15, "…": 0.5}
SENTENCE_PAUSE = 0.4  # 。！？!?.
OTHER_PAUSE = 0.25  # ；：;: and a clause without a mark
TRAILING = "」』”’）)\"' \n\t"
FRAME_S = 0.01
QUIET = 328  # frame RMS below -40 dBFS of full scale counts as silence
GAP_FRAMES = 12  # a silent run this long is a pause a clause may end in
EARLY, LATE = 0.85, 1.6  # a boundary is looked for from EARLY times its estimate; at LATE it falls in the quietest frame


def pause_s(text):
    """Seconds of silence after a group's last clause."""
    mark = text.rstrip(TRAILING)[-1:]
    if mark in PAUSES:
        return PAUSES[mark]
    return SENTENCE_PAUSE if mark and mark in "。！？!?." else OTHER_PAUSE


class Cuts:
    """Splits one request's PCM (s16le mono) among its clauses: boundary k is expected ends[k] samples in, and falls 60
    ms into the first pause after EARLY * ends[k], else in the quietest frame up to LATE * ends[k]. Audio from EARLY
    * ends[k] on is held until that boundary is placed."""

    def __init__(self, ends, rate):
        """ends: expected sample of each boundary between clauses, ascending; rate: samples per second."""
        self.ends, self.frame = ends, max(1, round(rate * FRAME_S))
        self.held = array("h")  # samples from `base` on, not yet given out
        self.base = 0
        self.index = 0  # the clause now receiving audio
        self.voiced = True  # a frame above QUIET came since the pause the last boundary fell in
        self._reset()

    def _reset(self):
        if self.voiced:
            self.scanned = None  # absolute sample up to which frames have been looked at for the current boundary
        self.run = 0
        self.quietest = None  # (rms, absolute sample in the middle of that frame)

    def feed(self, pcm):
        """[(clause index, pcm)] this audio completes, in order."""
        self.held.frombytes(pcm)
        return self._split(False)

    def end(self):
        """The rest, once the request's audio is over; a clause the audio never reached gets none."""
        return self._split(True)

    def _split(self, last):
        out = []
        while self.index < len(self.ends):
            expected = self.ends[self.index]
            early = int(expected * EARLY)
            if self.scanned is None:
                self.scanned = max(early, self.base)
            cut = self._scan(early, int(expected * LATE))
            if cut is None and last:
                cut = self.quietest[1] if self.quietest else self.base + len(self.held)
            if cut is None:
                self._give(out, min(early, self.scanned, self.base + len(self.held)))
                return out
            self._give(out, cut)
            self.index += 1
            self._reset()
        self._give(out, self.base + len(self.held))
        return out

    def _scan(self, early, late):
        """Where the current boundary falls, judged on the whole frames held from `scanned` on; None: not yet. After a
        boundary placed in a pause, the frames before early only show where that pause ends, and the next boundary
        falls after it."""
        end = self.base + len(self.held)
        while self.scanned + self.frame <= end:
            if self.voiced and self.scanned < early:
                self.scanned = early
                continue
            at = self.scanned - self.base
            frame = self.held[at:at + self.frame]
            rms = (sum(s * s for s in frame) / len(frame)) ** 0.5
            self.scanned += self.frame
            self.voiced = self.voiced or rms >= QUIET
            if not self.voiced or self.scanned - self.frame < early:
                continue
            self.run = self.run + 1 if rms < QUIET else 0
            if self.quietest is None or rms < self.quietest[0]:
                self.quietest = (rms, self.scanned - self.frame // 2)
            if self.run >= GAP_FRAMES:
                self.voiced = False
                return self.scanned - GAP_FRAMES // 2 * self.frame
            if self.scanned >= late:
                return self.quietest[1]
        return None

    def _give(self, out, upto):
        """Gives the held samples before absolute sample upto to the current clause."""
        count = upto - self.base
        if count <= 0:
            return
        out.append((self.index, self.held[:count].tobytes()))
        del self.held[:count]
        self.base = upto
