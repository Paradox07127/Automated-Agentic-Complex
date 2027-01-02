"""A collaboration whose model and desktop are the test's: what a real one is asked and what reaches the mouse and keyboard."""
import base64
import io
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch

import numpy
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402
from character.guide import Guide  # noqa: E402
from infra import plugins  # noqa: E402
from infra.schema import problems  # noqa: E402
from live import sight  # noqa: E402
from live.provider import ProviderError  # noqa: E402,F401
from live.session import LiveSessions  # noqa: E402

SCREEN = {"x": 0, "y": 0, "width": 1600, "height": 900}  # points; a picture is 800 by 450, 2 points a pixel


def until(true, seconds=3):
    assert (found := support.wait_for(true, seconds, .003)), "it did not come to that"
    return found


def page(*labels, under=None):
    """A picture with these: (x and y of its middle, text, colour behind it or None). under: where the mouse pointer lies."""
    picture = Image.new("RGB", (800, 450), "white")
    draw = ImageDraw.Draw(picture)
    for x, y, text, back in labels:
        if back:
            draw.rounded_rectangle((x - 36, y - 12, x + 36, y + 12), 6, fill=back)
        draw.text((x, y), text, "white" if back == "blue" else "black", ImageFont.load_default(13), "mm")
    if under:
        x, y = under
        draw.polygon([(x, y), (x, y + 17), (x + 12, y + 12)], fill="black", outline="white")
    jpeg = io.BytesIO()
    picture.save(jpeg, "JPEG", quality=84)
    return base64.b64encode(jpeg.getvalue()).decode()


_decode = sight._gray


def _gray(jpeg):
    """A picture that is only a name shows nothing."""
    return _decode(jpeg) if str(jpeg).startswith("/9j/") else numpy.zeros((225, 400))


class Timers:
    """threading.Timer for a Guide: what is due goes off as go() lets time pass."""

    def __init__(self):
        self.now, self.due = 0, []

    def __call__(self, seconds, callback):
        at = self.now + seconds
        return SimpleNamespace(start=lambda: self.due.append((at, callback)), cancel=lambda: None)

    def go(self, seconds):
        end = self.now + seconds
        while due := [timer for timer in self.due if timer[0] <= end]:
            first = min(due, key=lambda timer: timer[0])
            self.due.remove(first)
            self.now = first[0]
            first[1]()
        self.now = end


class Talk:
    """The model: each reply is the next of `replies`, a text, an exception, or a function of (prompt, cancelled) that yields text."""

    keeps_cut = True

    def __init__(self):
        self.replies, self.asked, self.pictures, self.resets, self.closed = [], [], [], 0, False

    def recheck(self):
        pass  # reply() looks all the time

    def reply(self, text, jpeg, cancelled, billed):
        self.asked.append(text)
        self.pictures.append(jpeg)
        end = time.monotonic() + 5
        while not self.replies:
            if cancelled() or time.monotonic() > end:
                return
            time.sleep(.002)
        answer = self.replies.pop(0)
        if isinstance(answer, Exception):
            raise answer
        yield from answer(text, cancelled) if callable(answer) else [answer]
        billed({"input_tokens": 10, "output_tokens": 5})

    def settle(self):
        return False

    def reset(self):
        self.resets += 1

    def close(self):
        self.closed = True


class Voice:
    """The speech relay: what it was given to say, and what was cut."""

    engine = SimpleNamespace(provider="gsv_api")

    def __init__(self):
        self.clauses, self.emotions, self.begun, self.cut, self.heard = [], [], 0, [], ""

    def begin_utterance(self, *_):
        self.begun += 1
        return f"u{self.begun}"

    def add_clause(self, utterance, text, prepared=None, emotion=None):
        self.clauses.append(str(text))
        self.emotions.append(emotion)
        return f"s{len(self.clauses)}"

    def clause_ref(self, speech_id):
        return {"clause_id": speech_id}

    def end_utterance(self, utterance):
        pass

    def cancel_utterance(self, utterance):
        self.cut.append(utterance)
        return f"s{len(self.clauses)}"

    def heard_utterance(self, utterance):
        return self.heard

    def prepared_for(self, ready, text):
        return True

    def busy(self):
        return False


def _step_schema():
    """What C12 lets control.input's step be, its types written out."""
    types = json.loads((Path(__file__).resolve().parents[3] / "protocol/C12-platform-helper/ops.json").read_text(encoding="utf-8"))["types"]

    def whole(part):
        if isinstance(part, list):
            return [whole(p) for p in part]
        if not isinstance(part, dict):
            return part
        named = types[part["$ref"].rpartition("/")[2]] if "$ref" in part else {}
        return {k: whole(v) for k, v in {**named, **part}.items() if k not in ("$ref", "description")}
    return whole(types["control_step"])


STEP = _step_schema()


class Desktop:
    """The shell: takes every input unless `refuse` holds an answer for it, a code for one it refuses before anything goes out. One that
    the helper would not read fails the test."""

    def __init__(self):
        self.inputs, self.holds, self.counted, self.watches, self.refuse, self.open = [], [], [], [], {}, set()
        self.menu = False  # whether a menu was open at each input
        self.gate = None  # an Event the next inputs wait for
        self.after = lambda step: None  # what an input brings about

    def enter(self, run_id, started_at=None):
        self.open.add(run_id)

    def release(self, run_id, reason):
        self.open.discard(run_id)

    def call(self, run_id, name, args, *, timeout=None, is_current=lambda: True):
        if name == "desktop_watch":
            self.watches.append(args)
            return self.refuse.pop("watch", {})
        assert name == "desktop_input" and run_id in self.open
        if self.gate:
            self.gate.wait(3)
        step = args["step"]
        assert not (wrong := list(problems(STEP, step))), wrong
        answer = self.refuse.pop(step["kind"], None)
        if answer:
            return {"error": {"code": answer, "dispatched": False}} if isinstance(answer, str) else answer
        self.inputs.append(step)
        self.holds.append(args["hold"])
        self.counted.append(args["counted"])
        at = time.time()
        self.after(step)
        return {"input_at": at, "menu": self.menu}


class Collaboration:
    def __init__(self, case, relay=None, timer=threading.Timer, **options):
        """relay: a Voice that speaks what she says; None shows it only."""
        self.talk, self.desktop, self.events, self.lines, self.trace = Talk(), Desktop(), [], [], []
        self.controller = SimpleNamespace(tools=SimpleNamespace(desktop=self.desktop), jobs=None,
                                          server=SimpleNamespace(usage=None))
        self.hidden = False
        self.chat = SimpleNamespace(talk=self._talk, picture_limit=(2576, 4784))
        # over() sends a picture every few ms: its screen is never still, so each look at it would take all of SETTLE.
        for change in (patch.dict(plugins.resolved, computer_use=True), patch("live.turn.QUIET", .01), patch("live.turn.SETTLE", .03),
                       patch("live.sight._gray", _gray)):
            change.start()
            case.addCleanup(change.stop)
        options = {"controller": lambda: self.controller, **options}
        self.guide = Guide(self._publish, timer=timer)
        self.live = LiveSessions(self.guide, self._publish,
                                 lambda: self.hidden, lambda: ("claude", "model", "", self.chat), lambda: "zh", lambda: relay,
                                 trace=lambda kind, ident, status="ok", attrs=None: self.trace.append((status, attrs)), **options)
        case.addCleanup(lambda: self.live.stop("test"))
        self.seq = 0
        status, state = self.live.start()
        assert status == 200, state
        self.session_id = state["session_id"]
        self.frame()

    def _talk(self, rules, preferences):
        self.rules = rules
        return self.talk

    def _publish(self, event, data):
        self.events.append((event, data))
        if event == "line" and data["text_delta"]:
            self.lines.append(data["text_delta"])

    def frame(self, jpeg=None, window=7, pid=70, changed=1000, at=None, focus=SCREEN, **fields):
        self.seq += 1
        return self.live.frame(self.seq, jpeg or f"picture-{self.seq}", 800, 450, window, at or time.time(), [SCREEN],
                               [dict(x=0, y=0, width=800, height=450)], changed, focus, pid, self.session_id, **fields)

    def input(self, phase, **fields):
        return self.live.input({"session_id": self.session_id, "phase": phase, **fields})

    def say(self, text, *replies, **fields):
        """The user's request, and what the model writes to it."""
        self.talk.replies += replies
        status, body = self.input("text", text=text, **fields)
        assert status == 200, body

    @property
    def turn(self):
        # Finishing a turn clears it and publishes the final notice under this lock.
        with self.live._lock:
            return self.live._live and self.live._live.turn

    def notices(self):
        return [data["code"] for event, data in self.events if event == "live.notice"]

    def over(self, **frame):
        """Pictures keep coming, as from a screen in use, until the request is over."""
        def step():
            if self.turn:
                self.frame(**frame)
            return not self.turn
        until(step, 6)

    def asks(self, n):
        until(lambda: self.frame() and len(self.talk.asked) >= n)
        return self.talk.asked[n - 1]

    def panel(self):
        return self.input("panel")[1]
