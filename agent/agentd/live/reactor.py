"""What a live session's model gives, carried out: what she says in her own voice and in the bubble, as a character
line is, and her marks on the user's window through the guide."""
import logging
import math
import secrets
import threading

from brain.markers import Unsounded
from live.commands import PAGE_LAYOUTS, SHAPES
from live.geometry import contains, projection
from live.provider import Mark
from voice.clauses import MIN_CLAUSE, ClauseSplitter
from voice.speech import SpeechRelay
from voice.voice_provider import ENGINE_INFO

LOG = logging.getLogger(__name__)


class Reactor:
    """voice() -> the SpeechRelay that voices a reply begun now, None while lines are shown only. guide: the Guide her
    marks go up on, owned by this reactor. publish(event, data): the feed's. language: she speaks it, as the splitter
    cuts clauses. dismissed(mark_id, revision): the user closed one of her marks, made under that revision. revision() ->
    the session's request revision now."""

    def __init__(self, voice, guide, publish, language, clock, dismissed, *, revision, page_text=False, measure=None):
        self.page_text = page_text
        self._measure = measure
        self._voice, self._guide, self._publish, self._clock = voice, guide, publish, clock
        self._dismissed, self._revision = dismissed, revision
        self._language = language if language in MIN_CLAUSE else "zh"
        self._line = None  # line_id of the reply going out now
        self._relay = self._utterance = self._splitter = self._shown = None  # of that reply
        self._fed = 0  # characters of that reply fed to its splitter
        self._said = ""  # what the bubble shows of that reply
        self._journal = self._first_clause = None
        self._spoken = None  # (relay, utterance_id) of the last reply voiced
        self._pending = {}  # pen marks awaiting their spoken clause: id -> (mark, frame, characters fed before it)
        self._cued = {}  # speech_id -> marks, released on the renderer's playback receipt
        self._listening = self._prepared = None
        self._startless = False  # an arrow without its start was dropped and logged

    def bind(self, journal):
        self._journal, self._first_clause = journal, None

    def listen(self, frame, current):
        if frame and frame["pid"] and frame["window_id"]:
            self._guide.glance(self, {"pid": frame["pid"], "window_id": frame["window_id"],
                                     "bounds": frame.get("focus") or frame["bounds"]})
        relay = self._voice()
        if not isinstance(relay, SpeechRelay) or not ENGINE_INFO[relay.engine.provider].prepare_local:
            return
        ticket = self._listening = object()
        text = {"en": "I'm listening. ", "ja": "はい。"}.get(self._language, "嗯，我在。")

        def valid():
            return self._listening is ticket and current() and self._voice() is relay

        def prepare():
            try:
                ready = relay.prepare_local(text, valid)
                if ready and valid():
                    self._prepared = (ticket, relay, text, ready)
            except Exception:
                LOG.warning("live acknowledgement unavailable")
        threading.Thread(target=prepare, name="live-voice-cue", daemon=True).start()

    def acknowledge(self):
        """A short local response in the same utterance as the answer. Never wait for it, never claim success."""
        prepared, ticket = self._prepared, self._listening
        self._prepared = self._listening = None
        if not prepared or ticket is not prepared[0]:
            return False
        _, relay, text, ready = prepared
        if relay is not self._voice() or relay.busy() or not relay.prepared_for(ready, text):
            return False
        self._begin(relay)
        self._send(text, False)
        self._first_clause = relay.add_clause(self._utterance, text, prepared=ready)
        return True

    def rest(self):
        self._listening = self._prepared = None
        self._guide.glance(self, None)

    def _begin(self, relay):
        self._line = f"live-{secrets.token_hex(6)}"
        self._relay = relay
        # Its model is told of no inline sound: one it writes anyway is neither voiced nor shown.
        self._splitter = ClauseSplitter(self._language, ENGINE_INFO[relay.engine.provider].clauses if relay else "gsv")
        self._shown = Unsounded()
        if relay is not None:
            # A live reply belongs to no turn: generation None, so a newer turn's does not drop it.
            self._utterance = relay.begin_utterance(self._line, None, None, "clause_end")
            self._spoken = (relay, self._utterance)

    def say(self, piece):
        """A provider Say: the first of a reply begins its line and utterance, its final one ends both."""
        if self._line is None:
            if not piece.text.strip():
                return
            self._begin(self._voice())
        if piece.text:
            shown = self._shown.feed(piece.text)
            if shown:
                self._send(shown, False)
                self._said += shown
            self._fed += len(piece.text)
            self._add(self._splitter.feed(piece.text))
        if piece.final:
            self.end()

    def end(self, cut=False):
        """The reply going out ends where it is; cut: and what of it is still to be voiced is not."""
        if self._line is None:
            if not cut:
                self._draw_pending()
            return
        if not cut:
            self._add(self._splitter.close())
            self._draw_pending()
        if self._utterance is not None:
            self._relay.end_utterance(self._utterance)
        self._send("" if cut else self._shown.close(), True, cut)
        self._line = self._relay = self._utterance = self._splitter = self._shown = None
        self._fed = 0
        self._said = ""

    def target(self, frame, rect, title=None, *, pointing=True):
        """Lead with her gaze and a point, without waiting for locomotion or animation."""
        bounds = frame.get("focus") or frame["bounds"]
        target = {"pid": frame["pid"], "window_id": frame["window_id"], "bounds": bounds}
        if self._journal:
            self._journal.elapsed("submit_to_point")
        for key in ("press", "motion", "confirmed"):
            self._guide.unmark(self, ("action", key))
        # On the shared desktop the label is already on the control. Keep its local text off the drawing canvas.
        revision = self._revision()
        self._guide.mark(self, ("action", "target"), "box", frame["window_id"], rect, None if frame.get("screens") else title, target=target,
                         closed=lambda: self._dismissed("target", revision), duration=420, gesture="live" if pointing else "look")
        self._guide.mark(self, ("action", "pointer"), "pointer", frame["window_id"], rect, duration=140)

    def candidates(self, frame, controls):
        revision = self._revision()
        for index, control in enumerate(controls, 1):
            self._guide.mark(self, ("action", f"choice-{index}"), "box", frame["window_id"], control.rect,
                             f"{index} · {control.label}", closed=lambda: self._dismissed("choice", revision))

    def fade_actions(self):
        self._guide.fade_actions(self)

    def confirmed(self, frame, rect):
        """A check beside the control is local evidence, never a model prediction."""
        edge = rect["x"] + rect["width"]
        width = (frame.get("focus") or frame["bounds"])["width"]
        badge = dict(x=max(0, min(width - 20, edge + 4)), y=max(0, rect["y"]), width=18, height=14)
        self._guide.mark(self, ("action", "confirmed"), "ink", frame["window_id"], badge,
                         points=[dict(x=0, y=.5), dict(x=.35, y=1), dict(x=1, y=0)], duration=160)

    def pressed(self, frame, rect, params, *, dispatch):
        bounds = frame.get("focus") or frame["bounds"]
        target = {"pid": frame["pid"], "window_id": frame["window_id"], "bounds": bounds}
        kind = params["action"]
        if kind == "drag":
            self._guide.mark(self, ("action", "motion"), "arrow", frame["window_id"], rect,
                             start=dict(x=params["x"], y=params["y"]), duration=180)
        elif kind == "scroll":
            sign = 1 if params["delta_y"] > 0 else -1
            self._guide.mark(self, ("action", "motion"), "arrow", frame["window_id"], rect,
                             start=dict(x=params["x"], y=params["y"] + 44 * sign), duration=120)
        elif kind in ("set_value", "insert_text"):
            # The typing cue stays on the field edge and never repeats private text.
            rect = dict(rect, width=min(14, rect["width"]), height=min(20, rect["height"]))
        self._guide.mark(self, ("action", "press"), "ring", frame["window_id"], rect, duration=480,
                         target=target if dispatch else None, pressed=dispatch, gesture="live")

    def draw(self, command, frame, *, with_speech=False, before_click=False):
        op, a = command.op, command.args
        def box(x, y, w, h):
            return {"x": x, "y": y, "width": w, "height": h}

        def bounds(points):
            xs, ys = zip(*points)
            return box(min(xs), min(ys), max(max(xs) - min(xs), 1), max(max(ys) - min(ys), 1))
        seq = command.seq
        if op == "point":
            mark = Mark("@target", "box", box(*a[:4]), seq, a[4] if len(a) == 5 else None)
        elif op in ("look", "move", "walk", "unit"):
            mark = Mark("@target", "pointer", _around(frame, a[0], a[1], 12), seq, speed=a[2] if len(a) > 2 else 0)
        elif op in ("path", "ink", "highlight"):
            mark = Mark(a[0], op, bounds(a[2]), seq, points=tuple(a[2]), speed=a[1])
        elif op == "sketch":
            points, breaks = [], []
            for line in a[2]:
                if points:
                    breaks.append(len(points))
                points.extend(line)
            mark = Mark(a[0], op, bounds(points), seq, points=tuple(points), speed=a[1], breaks=tuple(breaks))
        elif op == "arc":
            mark = Mark(a[0], op, box(*a[1:5]), seq, angles=a[5:])
        elif op == "line":
            points = (a[1:3], a[3:])
            mark = Mark(a[0], op, bounds(points), seq, points=points)
        elif op == "arrow":
            mark = Mark(a[0], op, _around(frame, a[3], a[4], 2), seq, start={"x": a[1], "y": a[2]})
        elif op in PAGE_LAYOUTS:
            mark = Mark(a[0], "note", box(a[1], a[2], 1, 1), seq, a[3], typography=(*a[4:], op))
        else:
            mark = Mark(a[0], op, box(*a[1:5]), seq, a[5] if len(a) == 6 else None)
        self._discard_mark(mark.id)
        if with_speech and mark.shape in SHAPES and self._voice() is not None:
            if self._place(mark, frame) is None:
                return False
            # Playback can be much later than the end of capture. Measure the blank area now
            # and reveal the mark only when its clause is heard. No pixels need to survive.
            if self.page_text and self._measure and mark.typography and mark.typography[-1] == "inline":
                self.mark(mark, frame, measure=True)
            self._pending[mark.id] = (mark, frame, self._fed)
            return True
        # A requested pointer before navigation stays on its own subject. A flight to that
        # spot would be recalled by the next button before reaching it. Lead with her gaze.
        gesture = op if op in ("look", "walk", "unit") else "look" if before_click else None
        return self.mark(mark, frame, gesture=gesture)

    def _draw_pending(self):
        for mark, frame, _ in self._pending.values():
            self.mark(mark, frame)
        self._pending.clear()

    def reached(self, speech_id, started=True):
        """Use audible playback, not synthesis time, as the start of an emphasized stroke."""
        if self._journal and self._first_clause and speech_id == self._first_clause:
            self._journal.heard(started)
        for mark, frame, _ in self._cued.pop(speech_id, {}).values():
            self.mark(mark, frame)

    def _discard_mark(self, key):
        self._pending.pop(key, None)
        for marks in self._cued.values():
            marks.pop(key, None)

    def mark(self, mark, frame, gesture=None, *, measure=False):
        """A provider Mark made on frame {"window_id", "width", "height"} (its pixels) of a window of "bounds" (points):
        up through the guide in window points, clipped to the window; False when it is malformed or falls outside."""
        placed = self._place(mark, frame)
        if placed is None:
            return False
        window_id, bounds, rect, (ox, oy, sx, sy) = placed
        if measure:
            self._measure(window_id, rect["x"], rect["y"])
            return True
        start = {"x": ox + mark.start["x"] * sx, "y": oy + mark.start["y"] * sy} if mark.shape == "arrow" else None
        target = {"window_id": window_id, "pid": frame["pid"], "bounds": bounds} \
            if window_id else None
        # Relative coordinates travel with the rectangle through every window and DPI transform.
        r = mark.rect
        points = []
        for x, y in mark.points:
            points.append({"x": (x - r["x"]) / r["width"], "y": (y - r["y"]) / r["height"]})
        duration = 540 if mark.shape in ("ring", "box") else None
        if mark.speed and mark.points:
            length = sum(math.dist(a, b) for i, (a, b) in enumerate(zip(mark.points, mark.points[1:]), 1)
                         if i not in mark.breaks)
            duration = min(2000, max(1, round(1000 * length / mark.speed)))
        elif mark.speed:
            duration = min(2000, max(1, round(100000 / mark.speed)))
        # The session owns the style. A model cannot opt into page formatting in game mode.
        typography = None
        if self.page_text and mark.shape in ("note", "label"):
            family, size, weight, ink, paper, layout = mark.typography or (
                "sans", 14, 400, "#242424", "#FFFFFF", "card")
            typography = dict(family=family, size=size, weight=weight, ink=ink, paper=paper, layout=layout)
        if self._journal and mark.id == "@target":
            self._journal.elapsed("submit_to_point")
        revision = self._revision()
        self._guide.mark(self, mark.id, mark.shape, window_id, rect, mark.text, start,
                         closed=lambda: self._dismissed(mark.id, revision), target=target,
                         points=points, angles=mark.angles, duration=duration, gesture=gesture or "live", breaks=mark.breaks,
                         typography=typography)
        return True

    def _place(self, mark, frame):
        """(window_id, its bounds, mark's rect in their points, (origin x, y, scale x, y) of frame pixels in them), None when
        mark is malformed or falls outside."""
        if mark.shape == "arrow" and not _numbers(mark.start, ("x", "y")):
            if not self._startless:  # the shell draws no arrow without its start; a model may keep sending them
                LOG.info("live arrow dropped: no start")
                self._startless = True
            return None
        if mark.shape not in SHAPES | {"pointer"} or not _numbers(mark.rect, ("x", "y", "width", "height")) \
                or mark.shape in ("label", "note", "hand") and not mark.text:
            LOG.info("live mark dropped: malformed %s", mark.shape)
            return None
        r = mark.rect
        transform = projection(frame, **r)
        if not transform or mark.shape == "arrow" and projection(frame, **mark.start) != transform:
            return None
        ox, oy, sx, sy = transform
        left, top = ox + r["x"] * sx, oy + r["y"] * sy
        right, bottom = left + r["width"] * sx, top + r["height"] * sy
        window_id = frame["window_id"]
        bounds = frame["bounds"]
        if frame.get("screens"):
            focus = frame.get("focus")
            if contains(focus, left, top, right - left, bottom - top):
                bounds = focus
            else:
                window_id = None
        else:
            left, top = max(bounds["x"], left), max(bounds["y"], top)
            right = min(bounds["x"] + bounds["width"], right)
            bottom = min(bounds["y"] + bounds["height"], bottom)
        if right <= left or bottom <= top:
            return None
        dx, dy = (bounds["x"], bounds["y"]) if window_id else (0, 0)
        rect = {"x": left - dx, "y": top - dy, "width": right - left, "height": bottom - top}
        return window_id, bounds, rect, (ox - dx, oy - dy, sx, sy)

    def unmark(self, key):
        self._discard_mark(key)
        self._guide.unmark(self, key)

    def unmark_all(self, keep=()):
        self._pending.clear()
        self._cued.clear()
        self._guide.unmark(self, keep=keep)

    def interrupt(self):
        """What the user took in of the reply this cuts: what was voiced of it, or shown when it is not voiced; None
        when it cut nothing."""
        heard = self._said if self._line is not None and self._utterance is None else None
        self.end(cut=True)
        if self._spoken is not None:
            relay, utterance = self._spoken
            self._spoken = None
            # Asked after the cut: only then is the clause playing marked interrupted, with its played share.
            if relay.cancel_utterance(utterance, "client_cancel", immediate=True) and heard is None:
                heard = relay.heard_utterance(utterance)
        return heard

    def close(self, cut, *, keep_notes=False):
        """The session ended: its marks go, and cut, what she still has to say of it too: what interrupt() says."""
        self.bind(None)
        self.rest()
        heard = self.interrupt() if cut else self.end()
        self.unmark_all(("note", "sketch", "label", "hand") if keep_notes else ())
        return heard

    def _add(self, clauses):
        if self._utterance is not None:
            for clause in clauses:
                sid = self._relay.add_clause(self._utterance, clause)
                if sid and not self._first_clause:
                    self._first_clause = sid
                # A mark goes with the clause that voices the text after it; the rest wait for a later one.
                # A clause's end counts the spaces after its last word, which the next one's text may begin with.
                voiced = clause.end - (len(clause) - len(clause.rstrip()))
                heard = {key: pending for key, pending in self._pending.items() if pending[2] < voiced}
                if sid and heard:
                    self._cued[sid] = heard
                    for key in heard:
                        del self._pending[key]

    def _send(self, text, final, cancelled=False):
        """The reply's feed `line` event, as a character line's (daemon/turns.py _line) but of no turn or conversation."""
        self._publish("line", {"line_id": self._line, "text_delta": text, "intents": [], "points": [], "final": final,
                               "speak": self._utterance is not None, "utterance_id": self._utterance,
                               "cancelled": cancelled, "error": None, "generation": None, "reason": None,
                               "remembered": False, "run_id": None, "lane": "character", "conversation_id": None})


def _around(frame, x, y, side):
    """A side-pixel square on the point (x, y), kept inside the view of frame that holds the point."""
    views = frame["views"] if frame.get("screens") else [{"x": 0, "y": 0, "width": frame["width"], "height": frame["height"]}]
    view = next((v for v in views if contains(v, x, y)), None)
    if view is None:
        return {"x": max(0, x - side // 2), "y": max(0, y - side // 2), "width": side, "height": side}
    left = max(view["x"], min(x - side // 2, view["x"] + view["width"] - side))
    top = max(view["y"], min(y - side // 2, view["y"] + view["height"] - side))
    return {"x": left, "y": top, "width": side, "height": side}


def _numbers(value, keys):
    return isinstance(value, dict) and all(isinstance(value.get(k), (int, float)) and not isinstance(value[k], bool)
                                           and math.isfinite(value[k]) for k in keys)
