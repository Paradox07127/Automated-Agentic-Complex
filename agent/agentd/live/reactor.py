"""What a live session's model gives, carried out: what she says in her own voice and in the bubble, as a character
line is, and her marks on the user's window through the guide."""
import logging
import math
import secrets

from live.provider import SHAPES
from voice.clauses import MIN_CLAUSE, ClauseSplitter

LOG = logging.getLogger(__name__)


class Reactor:
    """voice() -> the SpeechRelay that voices a reply begun now, None while lines are shown only. guide: the Guide her
    marks go up on, owned by this reactor. publish(event, data): the feed's. language: she speaks it, as the splitter
    cuts clauses. dismissed(mark_id): the user closed one of her marks."""

    def __init__(self, voice, guide, publish, language, clock, dismissed):
        self._voice, self._guide, self._publish, self._clock = voice, guide, publish, clock
        self._dismissed = dismissed
        self._language = language if language in MIN_CLAUSE else "zh"
        self._line = None  # line_id of the reply going out now
        self._relay = self._utterance = self._splitter = None  # of that reply
        self._spoken = None  # (relay, utterance_id) of the last reply voiced
        self._startless = False  # an arrow without its start was dropped and logged

    def say(self, piece):
        """A provider Say: the first of a reply begins its line and utterance, its final one ends both."""
        if self._line is None:
            if not piece.text.strip():
                return
            self._line = f"live-{secrets.token_hex(6)}"
            self._relay = self._voice()
            self._splitter = ClauseSplitter(self._language)
            if self._relay is not None:
                # A live reply belongs to no turn: generation None, so a newer turn's does not drop it.
                self._utterance = self._relay.begin_utterance(self._line, None, None, "clause_end")
                self._spoken = (self._relay, self._utterance)
        if piece.text:
            self._send(piece.text, False)
            self._add(self._splitter.feed(piece.text))
        if piece.final:
            self.end()

    def end(self, cut=False):
        """The reply going out ends where it is; cut: and what of it is still to be voiced is not."""
        if self._line is None:
            return
        if not cut:
            self._add(self._splitter.close())
        if self._utterance is not None:
            self._relay.end_utterance(self._utterance)
        self._send("", True, cut)
        self._line = self._relay = self._utterance = self._splitter = None

    def mark(self, mark, frame):
        """A provider Mark made on frame {"window_id", "width", "height"} (its pixels) of a window of "bounds" (points):
        up through the guide in window points, clipped to the window; False when it is malformed or falls outside."""
        if mark.shape == "arrow" and not _numbers(mark.start, ("x", "y")):
            if not self._startless:  # the shell draws no arrow without its start; a model may keep sending them
                LOG.info("live arrow dropped: no start")
                self._startless = True
            return False
        if mark.shape not in SHAPES or not _numbers(mark.rect, ("x", "y", "width", "height")) \
                or mark.shape == "label" and not mark.text:
            LOG.info("live mark dropped: malformed %s", mark.shape)
            return False
        sx, sy = frame["bounds"]["width"] / frame["width"], frame["bounds"]["height"] / frame["height"]
        r = mark.rect
        left, top = max(0.0, r["x"] * sx), max(0.0, r["y"] * sy)
        right = min(frame["bounds"]["width"], (r["x"] + r["width"]) * sx)
        bottom = min(frame["bounds"]["height"], (r["y"] + r["height"]) * sy)
        if right <= left or bottom <= top:
            LOG.info("live mark dropped: outside the window")
            return False
        start = {"x": mark.start["x"] * sx, "y": mark.start["y"] * sy} if mark.shape == "arrow" else None
        window_id = frame["window_id"]
        bounds = frame["bounds"]
        if frame.get("screens"):
            # Desktop pictures and marks share the same top-left coordinate space (including negative origins).
            left, right = left + bounds["x"], right + bounds["x"]
            top, bottom = top + bounds["y"], bottom + bounds["y"]
            inside = lambda b: b["x"] <= left < right <= b["x"] + b["width"] and \
                b["y"] <= top < bottom <= b["y"] + b["height"]
            if not any(inside(screen) for screen in frame["screens"]):
                return False
            focus = frame.get("focus")
            origin = bounds
            if focus and inside(focus):
                bounds = focus
                left, right = left - focus["x"], right - focus["x"]
                top, bottom = top - focus["y"], bottom - focus["y"]
            else:
                window_id = None
            if start:
                for k in ("x", "y"):
                    start[k] += origin[k] - (bounds[k] if window_id else 0)
        target = {"window_id": window_id, "pid": frame["pid"], "bounds": bounds} \
            if window_id and mark.shape == "box" and mark.id == "target" else None
        self._guide.mark(self, mark.id, mark.shape, window_id,
                         {"x": left, "y": top, "width": right - left, "height": bottom - top}, mark.text, start,
                         closed=lambda: self._dismissed(mark.id), target=target)
        return True

    def unmark(self, key):
        self._guide.unmark(self, key)

    def unmark_all(self):
        self._guide.unmark(self)

    def interrupt(self):
        self.end(cut=True)
        if self._spoken is not None:
            self._spoken[0].cancel_utterance(self._spoken[1], "client_cancel", immediate=True)
            self._spoken = None

    def close(self, cut):
        """The session ended: its marks go, and cut, what she still has to say of it too."""
        if cut:
            self.interrupt()
        else:
            self.end()
        self.unmark_all()

    def _add(self, clauses):
        if self._utterance is not None:
            for clause in clauses:
                self._relay.add_clause(self._utterance, clause)

    def _send(self, text, final, cancelled=False):
        """The reply's feed `line` event, as a character line's (daemon/turns.py _line) but of no turn or conversation."""
        self._publish("line", {"line_id": self._line, "text_delta": text, "intents": [], "points": [], "final": final,
                               "speak": self._utterance is not None, "utterance_id": self._utterance,
                               "cancelled": cancelled, "error": None, "generation": None, "reason": None,
                               "remembered": False, "run_id": None, "lane": "character", "conversation_id": None})


def _numbers(value, keys):
    return isinstance(value, dict) and all(isinstance(value.get(k), (int, float)) and not isinstance(value[k], bool)
                                           and math.isfinite(value[k]) for k in keys)
