import functools
import logging
import math
import secrets
import threading

from brain.markers import Unsounded
from character.guide import MARKS
from infra.fault import fault
from live.commands import PAGE_LAYOUTS, SHAPES
from live.geometry import contains, projection
from live.guidance import localized
from live.provider import Mark
from voice.clauses import MIN_CLAUSE, ClauseSplitter
from voice.pacing import sounding
from voice.speech import SpeechRelay
from voice.voice_provider import ENGINE_INFO

LOG = logging.getLogger(__name__)
USER = {"window_id": None, "target": None, "gesture": "user"}


class Reactor:
    def __init__(self, voice, guide, publish, language, dismissed, revision, page_text, measure, recording,
                 speech_cancelled, feels=lambda line_id, clause, intent, emotion: None):
        self.page_text = page_text
        self._recording = recording
        self._measure = measure
        self._speech_cancelled = speech_cancelled  # (speech_id or not a string, reason): the renderer stops playing
        self._feels = feels
        self._voice, self._guide, self._publish = voice, guide, publish
        self._dismissed, self._revision = dismissed, revision
        self._language = language if language in MIN_CLAUSE else "zh"
        self._line = None
        self._relay = self._utterance = self._splitter = self._shown = None
        self._fed = 0
        self._said = ""
        self._read = 0  # seconds the last line of this request would take to say, when it was only shown
        self._journal = self._first_clause = None
        self._spoken = None
        self._pending = {}
        self._cued = {}
        self._drawn = set()  # the ids of this request's own marks
        self._screen = None  # the display her marks are on
        self._left = {}  # by window, the newest picture of it whose marks a scroll took down
        self._at = None  # the rect on the screen around the last place of this request she clicked, dragged to or counted down at
        self._last = None  # the speech id of the first clause she said last
        self._feelings = {}  # by speech id, of clauses not heard yet: (the line, its relay, intent, emotion)
        self._felt = False  # whether her face or body shows a feeling she was given here
        self._listening = self._prepared = None
        self.result = None  # what the last request came to: one of turn.KINDS, handed_off, failed, stopped, taken_over; None when not known

    def ended(self, result):
        self.result = result
        if result == "ask":
            self._guide.glance(self, USER)

        def speaking():
            relay = self._voice()
            return relay is not None and relay.busy()
        self._guide.let_go_after(self, speaking, self._read, USER if result == "ask" else None)

    def bind(self, journal):
        """journal: of a new request, None when one is cut."""
        if journal:
            self._guide.let_go()
            self._read = 0
        self._journal, self._first_clause = journal, None
        self._at = None
        self._drawn.clear()

    def listen(self, frame, current):
        if frame:
            self._guide.let_go()
        self._face(frame, "look")
        relay = self._voice()
        if not isinstance(relay, SpeechRelay) or not ENGINE_INFO[relay.engine.provider].local:
            return
        ticket = self._listening = object()
        text = localized(self._language, "嗯，我在。", "I'm listening. ", "はい。")

        def valid():
            return self._listening is ticket and current() and self._voice() is relay

        def prepare():
            try:
                ready = relay.prepare_local(text, valid)
                if ready and valid():
                    self._prepared = (ticket, relay, text, ready)
            except Exception as error:
                LOG.warning("live acknowledgement unavailable", extra=fault(error))
        threading.Thread(target=prepare, name="live-voice-cue", daemon=True).start()

    def cue(self):
        """The line prepared since listen(), for acknowledge() after a close(); None when it is not ready."""
        prepared, ticket = self._prepared, self._listening
        self._prepared = self._listening = None
        return prepared if prepared and ticket is prepared[0] else None

    def acknowledge(self, cue):
        """True when it began. Never wait for it, never claim success."""
        if not cue or self._line is not None:
            return False
        _, relay, text, ready = cue
        if relay is not self._voice() or relay.busy() or not relay.prepared_for(ready, text):
            return False
        self._begin(relay)
        self._send(text, False)
        self._first_clause = relay.add_clause(self._utterance, text, prepared=ready)
        return True

    def rest(self):
        self._listening = self._prepared = None
        self._guide.glance(self, None)

    def stage(self, stage, frame, unseen=False):
        """What the request is at now, as live.notice tells it. frame: the newest picture's, None without one. unseen: the user wants
        her not to look at the screen."""
        if stage == "reconnect":
            return
        if stage == "user":
            self._guide.glance(self, USER)
        elif unseen:
            self._guide.let_go()
            self._guide.glance(self, None)
        elif self._at:
            self._guide.glance(self, {"window_id": None, "target": None, "rect": self._at, "gesture": "look"})
        else:
            self._face(frame, "think" if stage in ("think", "search") else "look")

    def _face(self, frame, gesture):
        """She looks at the whole window in front, where there is one."""
        if frame and frame["pid"] and frame["window_id"]:
            size = frame["focus"]
            self._guide.glance(self, {"window_id": frame["window_id"], "target": _window(frame), "gesture": gesture,
                                      "rect": dict(x=0, y=0, width=size["width"], height=size["height"])})

    def _begin(self, relay):
        self._line = f"live-{secrets.token_hex(6)}"
        self._relay = relay
        self._splitter = ClauseSplitter(self._language, bool(relay) and ENGINE_INFO[relay.engine.provider].breeze)
        self._shown = Unsounded()
        if relay is not None:
            # A live reply belongs to no turn: generation None, so a newer turn's does not drop it.
            self._utterance = relay.begin_utterance(self._line, None, None, "clause_end")
            self._spoken = (relay, self._utterance)

    def say(self, text, emotion=None, intent="none", *, final=True):
        """text: a whole utterance, spoken without waiting for the next. final: the line ends with it. Her face and body show emotion and
        intent as it begins to be heard."""
        if self._line is None:
            if not text.strip():
                return
            self._begin(None if self._recording() else self._voice())  # never into the user's open microphone
        shown = self._shown.feed(text)
        if shown:
            self._send(shown, False)
            self._said += shown
        self._fed += len(text)
        first = self._add(self._splitter.feed(text) + self._splitter.close(), emotion)
        if first:
            self._last = first
            self._feelings[first] = self._line, self._relay, intent, emotion
        elif self._utterance is None and not self._recording():
            self._feel(self._line, None, intent, emotion)
        if final:
            self.end()

    def react(self, emotion, intent):
        """What she said last shows it, or she does at once when that was heard already."""
        if self._last in self._feelings:
            self._feelings[self._last] = *self._feelings[self._last][:2], intent, emotion
        elif not self._recording():
            self._feel(f"live-{secrets.token_hex(6)}", None, intent, emotion)

    def _feel(self, line_id, clause, intent, emotion):
        plain = intent == "none" and not emotion
        if self._felt or not plain:
            self._felt = not plain
            self._feels(line_id, clause, intent, emotion)

    def end(self, cut=False):
        if self._line is None:
            if not cut:
                self._draw_pending()
            return
        if not cut:
            self._add(self._splitter.close())
            self._draw_pending()
        if self._utterance is not None:
            self._relay.end_utterance(self._utterance)
        self._read = sounding(self._said) if self._utterance is None else 0
        self._send("" if cut else self._shown.close(), True, cut)
        self._line = self._relay = self._utterance = self._splitter = self._shown = None
        self._fed = 0
        self._said = ""

    def fade_actions(self):
        self._guide.fade_actions(self)

    def press(self, frame, x, y, landed=False):
        """Where her next input goes; landed: where it went."""
        self._act("press", "press", "ring", frame, x, y, 480, landed=landed)

    def move(self, frame, x, y):
        """Where the mouse goes and presses nothing."""
        self._act("press", "hover", "pointer", frame, x, y, 480)

    def drag(self, frame, x, y, end_x, end_y, landed=False):
        """The way her next drag goes: she looks at its start, and at its end once it landed."""
        ox, oy, sx, sy = projection(frame, x, y)
        start, end = ({"x": ox + px * sx, "y": oy + py * sy} for px, py in ((x, y), (end_x, end_y)))

        def around(at, side):
            return {"x": at["x"] - side / 2, "y": at["y"] - side / 2, "width": side, "height": side}
        self._turn_to(frame, x, y)
        self._at = _on_screen(frame, *((end_x, end_y) if landed else (x, y)))
        # On the screen, as the drag may move the window.
        self._guide.mark(self, ("action", "press"), "arrow", None, around(end, 2), start=start, duration=480, gesture="live",
                         act="press", look=self._at, moved=landed)

    def hold(self, frame, x, y, seconds):
        """The countdown on the control her next steps begin with."""
        self._act("hold", "hover", "hold", frame, x, y, int(seconds * 1000))

    def _act(self, name, act, kind, frame, x, y, duration, landed=False):
        placed = self._place(Mark("@" + name, kind, {"x": x - 14, "y": y - 14, "width": 28, "height": 28}), frame, {"x": x, "y": y})
        if placed:
            window_id, _, rect, _ = placed
            self._turn_to(frame, x, y)
            self._at = _on_screen(frame, x, y)
            self._guide.mark(self, ("action", name), kind, window_id, rect, duration=duration, gesture="live",
                             target=_window(frame) if window_id else None, act=act, moved=landed)

    def draw(self, command, frame, *, with_speech=False):
        """False for a mark outside the frame, None for a new one past the most that stay up."""
        op, a = command.op, command.args
        def box(x, y, w, h):
            return {"x": x, "y": y, "width": w, "height": h}

        def bounds(points):
            xs, ys = zip(*points)
            return box(min(xs), min(ys), max(max(xs) - min(xs), 1), max(max(ys) - min(ys), 1))
        if op == "point":
            mark = Mark("@target", "box", box(*a[:4]), a[4] if len(a) == 5 else None)
        elif op in ("look", "walk"):
            mark = Mark("@target", "pointer", _around(frame, *a, 12))
        elif op in ("path", "ink", "highlight"):
            mark = Mark(a[0], op, bounds(a[2]), points=tuple(a[2]), speed=a[1])
        elif op == "sketch":
            points, breaks = [], []
            for line in a[2]:
                if points:
                    breaks.append(len(points))
                points.extend(line)
            mark = Mark(a[0], op, bounds(points), points=tuple(points), speed=a[1], breaks=tuple(breaks))
        elif op == "arc":
            mark = Mark(a[0], op, box(*a[1:5]), angles=a[5:])
        elif op == "line":
            points = (a[1:3], a[3:])
            mark = Mark(a[0], op, bounds(points), points=points)
        elif op == "arrow":
            mark = Mark(a[0], op, _around(frame, a[3], a[4], 2), start={"x": a[1], "y": a[2]})
        elif op in PAGE_LAYOUTS:
            mark = Mark(a[0], "note", box(a[1], a[2], 1, 1), a[3], typography=(*a[4:], op))
        else:
            mark = Mark(a[0], op, box(*a[1:5]), a[5] if len(a) == 6 else None)
        if mark.id != "@target" and mark.id not in self._drawn and len(self._drawn) >= MARKS:
            return None
        self._discard_mark(mark.id)
        if self._place(mark, frame) is None:
            return False
        if mark.id != "@target":
            self._drawn.add(mark.id)
        if with_speech and mark.shape in SHAPES and self._voice() is not None:
            if self.page_text and mark.typography and mark.typography[-1] == "inline":
                self.mark(mark, frame, measure=True)
            self._pending[mark.id] = (mark, frame, self._fed)
            return True
        return self.mark(mark, frame, gesture=op if op in ("look", "walk") else None)

    def _draw_pending(self):
        for mark, frame, _ in self._pending.values():
            self.mark(mark, frame)
        self._pending.clear()

    def reached(self, speech_id, started=True):
        if self._journal and self._first_clause and speech_id == self._first_clause:
            self._journal.heard(started)
        if speech_id in self._feelings:
            line_id, relay, intent, emotion = self._feelings.pop(speech_id)
            self._feel(line_id, relay.clause_ref(speech_id) if started else None, intent, emotion)
        for mark, frame, _ in self._cued.pop(speech_id, {}).values():
            self.mark(mark, frame)

    def _discard_mark(self, key):
        self._pending.pop(key, None)
        for marks in self._cued.values():
            marks.pop(key, None)

    def mark(self, mark, frame, gesture=None, *, measure=False):
        placed = self._place(mark, frame)
        if placed is None:
            return False
        window_id, bounds, rect, (ox, oy, sx, sy) = placed
        if window_id in self._left and frame["seq"] <= self._left[window_id]:
            return False
        if measure:
            self._measure(window_id, rect["x"], rect["y"])
            return True
        start = {"x": ox + mark.start["x"] * sx, "y": oy + mark.start["y"] * sy} if mark.shape == "arrow" else None
        target = {"window_id": window_id, "pid": frame["pid"], "bounds": bounds} if window_id else None
        r = mark.rect
        points = [{"x": (x - r["x"]) / r["width"], "y": (y - r["y"]) / r["height"]} for x, y in mark.points]
        duration = 540 if mark.shape in ("ring", "box") else None
        if mark.speed:
            length = sum(math.dist(a, b) for i, (a, b) in enumerate(zip(mark.points, mark.points[1:]), 1)
                         if i not in mark.breaks)
            duration = min(2000, max(1, round(1000 * length / mark.speed)))
        typography = None
        if self.page_text and mark.shape in ("note", "label"):
            family, size, weight, ink, paper, layout = mark.typography or (
                "sans", 14, 400, "#242424", "#FFFFFF", "card")
            typography = dict(family=family, size=size, weight=weight, ink=ink, paper=paper, layout=layout)
        if self._journal and mark.id == "@target":
            self._journal.elapsed("submit_to_point")
        revision = self._revision()
        self._turn_to(frame, r["x"], r["y"], mark.id)
        self._guide.mark(self, mark.id, mark.shape, window_id, rect, mark.text, start,
                         closed=functools.partial(self._gone, window_id, frame, revision), target=target,
                         points=points, angles=mark.angles, duration=duration, breaks=mark.breaks,
                         gesture="live" if gesture is None or gesture == "walk" and not window_id else gesture,  # a walk goes to a window's side
                         typography=typography)
        return True

    def _gone(self, window_id, frame, revision, reason):
        """A mark of that picture is off the screen: the user closed it, or its window was scrolled or went."""
        if reason == "user":
            self._dismissed(revision)
        elif window_id:
            self._left[window_id] = frame["seq"]

    def _turn_to(self, frame, x, y, key=None):
        """The shell shows the marks of one display only: before one at x, y those on another go."""
        screen = next(screen for view, screen in zip(frame["views"], frame["screens"]) if contains(view, x, y))
        if self._screen not in (None, screen):
            self._guide.unmark(self)
            self._drawn &= {key}
        self._screen = screen

    def _place(self, mark, frame, at=None):
        """(window_id, its bounds, the rect in them, (origin x, y, scale x, y)); None when the mark, or at in place of it, falls outside."""
        r = mark.rect
        transform = projection(frame, **(at or r))
        if not transform or mark.shape == "arrow" and projection(frame, **mark.start) != transform:
            return None
        ox, oy, sx, sy = transform
        left, top = ox + r["x"] * sx, oy + r["y"] * sy
        right, bottom = left + r["width"] * sx, top + r["height"] * sy
        window_id = frame["window_id"]
        bounds = frame["focus"]
        if not contains(bounds, left, top, right - left, bottom - top):
            window_id = None
        dx, dy = (bounds["x"], bounds["y"]) if window_id else (0, 0)
        rect = {"x": left - dx, "y": top - dy, "width": right - left, "height": bottom - top}
        return window_id, bounds, rect, (ox - dx, oy - dy, sx, sy)

    def unmark(self, key):
        self._drawn.discard(key)
        self._discard_mark(key)
        self._guide.unmark(self, key)

    def unmark_all(self, keep=()):
        self._pending.clear()
        self._cued.clear()
        self._guide.unmark(self, keep=keep)

    def interrupt(self):
        """What the user took in of the reply this cuts; None when it cut nothing."""
        self._feelings.clear()
        self._feel(f"live-{secrets.token_hex(6)}", None, "none", None)
        heard = self._said if self._line is not None and self._utterance is None else None
        self.end(cut=True)
        if self._spoken is not None:
            relay, utterance = self._spoken
            self._spoken = None
            if cut := relay.cancel_utterance(utterance):
                # Asked after the cut: only then is the clause playing marked interrupted, with its played share.
                if heard is None:
                    heard = relay.heard_utterance(utterance)
                self._speech_cancelled(cut, "client_cancel")
        return heard

    def close(self, *, keep_notes=False, looking=False):
        """looking: the user's words go on, and she keeps looking where she does."""
        self.bind(None)
        if looking:
            self._listening = self._prepared = None
        else:
            self.rest()
        heard = self.interrupt()
        self.unmark_all(("note", "sketch", "label", "hand") if keep_notes else ())
        return heard

    def _add(self, clauses, emotion=None):
        """The speech id of the first of them that will be spoken."""
        first = None
        if self._utterance is not None:
            for clause in clauses:
                sid = self._relay.add_clause(self._utterance, clause, emotion=emotion)
                first = first or sid
                if sid and not self._first_clause:
                    self._first_clause = sid
                # A clause's end counts the spaces after its last word, which the next one's text may begin with.
                voiced = clause.end - (len(clause) - len(clause.rstrip()))
                heard = {key: pending for key, pending in self._pending.items() if pending[2] < voiced}
                if sid and heard:
                    self._cued[sid] = heard
                    for key in heard:
                        del self._pending[key]
        return first

    def _send(self, text, final, cancelled=False):
        self._publish("line", {"line_id": self._line, "text_delta": text, "intents": [], "final": final,
                               "speak": self._utterance is not None, "utterance_id": self._utterance,
                               "cancelled": cancelled, "error": None, "generation": None, "reason": None,
                               "remembered": False, "run_id": None, "lane": "character", "conversation_id": None})


def _window(frame):
    return {"pid": frame["pid"], "window_id": frame["window_id"], "bounds": frame["focus"]}


def _on_screen(frame, x, y):
    """28 pixels of the picture around x, y as a rect on the screen."""
    ox, oy, sx, sy = projection(frame, x, y)
    return {"x": ox + (x - 14) * sx, "y": oy + (y - 14) * sy, "width": 28 * sx, "height": 28 * sy}


def _around(frame, x, y, side):
    view = next((v for v in frame["views"] if contains(v, x, y)), None)
    if view is None:
        return {"x": max(0, x - side // 2), "y": max(0, y - side // 2), "width": side, "height": side}
    left = max(view["x"], min(x - side // 2, view["x"] + view["width"] - side))
    top = max(view["y"], min(y - side // 2, view["y"] + view["height"] - side))
    return {"x": left, "y": top, "width": side, "height": side}
