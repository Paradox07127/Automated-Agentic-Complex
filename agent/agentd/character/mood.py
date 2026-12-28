"""Her mood: how far the user's touches and words and the ends of work moved each character from her usual self. It is kept in memory
alone, returns to usual by itself, and never decides whether she speaks."""
from collections import deque
from dataclasses import dataclass, field
import math
import random
import secrets
import threading
import time

# kind -> (pleasure and activity one of strength 1 adds, the group mood.changed names)
EVENTS = {
    "chat": (.01, .02, "talk"), "praise": (.10, .05, "talk"), "affection": (.10, -.05, "talk"), "play": (.08, .12, "talk"),
    "good_news": (.08, .10, "talk"), "confide": (0, -.05, "talk"), "apology": (.06, -.05, "talk"),
    "complaint": (-.09, .06, "talk"), "insult": (-.13, .12, "talk"),
    "pat": (.06, -.05, "touch"), "pinch": (.02, .05, "touch"), "pinch_annoyed": (-.03, .08, "touch"), "drag": (0, .05, "touch"),
    "gift": (.12, .10, "touch"), "back": (.04, .08, "return"),
    "done": (.04, .05, "task"), "failed": (-.10, -.04, "task"), "game": (.04, .06, "play")}
STRENGTH = {1: 1, 2: 1.5, 3: 2}
MOST = .11  # pleasure one event moves at most, short of happy and low
UP, DOWN = .7, .6  # pleasure stays between -DOWN and UP: the nearer to an end, the less an event moves it
LOWEST, HIGHEST = -.4, .6  # activity
HAPPY, PLEASED, LOW = .14, .05, .12  # pleasure from which a word holds; down begins at -PLEASED
STAY = .7  # of its entry, the pleasure down to which a word stays
AWAKE = .12  # activity from which she is lively, and lazy below its negative
HABIT, HABIT_LEAST, HABIT_MOST = .7, .25, 6  # each repeat of a kind counts this share of the one before, at least HABIT_LEAST
CROWD = .5  # what each recent event the same way takes off the next
HALF_UP, HALF_DOWN, HALF_ACTIVITY, HALF_HABIT, HALF_CROWD = 40 * 60.0, 32 * 60.0, 20 * 60.0, 30 * 60.0, 60 * 60.0  # half-lives, seconds
WAVE, WAVE_PERIOD = .08, (150 * 60.0, 240 * 60.0)  # the slow swing of her activity, and its period in seconds
SAME_TOUCH = 2.0  # seconds in which the renderer's word of a touch and the shell's click tell of one
TOUCHES = {"pat", "pinch"}
KEYS = 256  # how many of the latest are kept


@dataclass(frozen=True)
class Temper:
    """What her nature makes of what happens; 1 and 0 are the usual."""
    joy: float = 1.0  # the share of what is good
    hurt: float = 1.0  # the share of what is bad
    recover: float = 1.0  # how fast she returns to usual
    energy: float = 0.0  # her usual activity


@dataclass
class _State:
    at: float
    phase: float
    period: float
    temper: Temper = Temper()
    x: float = 0.0  # pleasure and activity, as distances from her usual
    y: float = 0.0
    habits: dict = field(default_factory=dict)  # kind -> how many of late
    crowd: list = field(default_factory=lambda: [0.0, 0.0])  # how many good and bad ones of late
    touched: dict = field(default_factory=dict)  # kind -> when it last counted
    pleasure: str = "normal"  # the word of her pleasure alone
    word: str = "normal"

    def activity(self):
        return self.temper.energy + self.y + WAVE * math.sin(math.tau * self.at / self.period + self.phase)

    def pass_to(self, now):
        passed = max(0.0, now - self.at)  # a clock set back must not make it grow
        self.at = now
        self.x *= 2 ** (-passed * self.temper.recover / (HALF_UP if self.x > 0 else HALF_DOWN))
        self.y *= 2 ** (-passed / HALF_ACTIVITY)
        self.habits = {kind: count * 2 ** (-passed / HALF_HABIT) for kind, count in self.habits.items()}
        self.crowd = [count * 2 ** (-passed / HALF_CROWD) for count in self.crowd]

    def take(self, kind, strength):
        pleasure, activity, _ = EVENTS[kind]
        count = self.habits.get(kind, 0)
        self.habits[kind] = min(HABIT_MOST, count + 1)
        share, bad = STRENGTH[strength] * max(HABIT_LEAST, HABIT ** count), pleasure < 0
        moved = pleasure * share * (self.temper.hurt if bad else self.temper.joy) / (1 + CROWD * self.crowd[bad])
        if abs(pleasure) > .01:
            self.crowd[bad] += 1
        room = (DOWN + self.x) / DOWN if bad else (UP - self.x) / UP
        self.x += max(-MOST, min(MOST, moved)) * max(0, min(1, room))
        self.y = max(LOWEST, min(HIGHEST, self.y + activity * share))

    def rename(self, group):
        """The attrs of mood.changed when her word is another now, else None. group: of the event that changed it, None for the time."""
        def holds(word, entry):
            return entry * (STAY if word == self.pleasure else 1)
        x, activity, before = self.x, self.activity(), self.word
        self.pleasure = "happy" if x >= holds("happy", HAPPY) else "low" if x <= -holds("low", LOW) else \
            "pleased" if x >= holds("pleased", PLEASED) else "down" if x <= -holds("down", PLEASED) else "normal"
        self.word = self.pleasure if self.pleasure != "normal" else \
            "lively" if activity >= AWAKE else "lazy" if activity <= -AWAKE else "normal"
        return None if self.word == before else \
            {"before": before, "after": self.word, "group": group, "x": round(x, 2), "y": round(activity, 2)}


class Mood:
    def __init__(self, on_stage, on_decision, clock=time.time, rng=random):
        """on_stage() -> the character who is shown, None while none is: then nothing changes and nothing is told."""
        self._on_stage, self._on_decision, self._clock, self._rng = on_stage, on_decision, clock, rng
        self._states = {}  # by character
        self._keys = deque(maxlen=KEYS)
        self._shown = "normal"  # the word last read
        self._lock = threading.Lock()

    def felt(self, kind, strength=1, key=None):
        """Takes one of EVENTS. key: names what happened, which counts once however often it is told."""
        group = EVENTS[kind][2]
        with self._lock:
            state = self._now()
            if state is None or key is not None and (kind, key) in self._keys:
                return
            if key is not None:
                self._keys.append((kind, key))
            changes = [state.rename(None)]
            if kind not in TOUCHES or state.at - state.touched.get(kind, -math.inf) >= SAME_TOUCH:
                state.touched[kind] = state.at
                state.take(kind, strength)
                changes.append(state.rename(group))
        self._tell(changes)

    def word(self):
        """What the contracts name her mood: low, down, normal, pleased, happy, lively or lazy."""
        with self._lock:
            state = self._now()
            if state is None:
                return self._shown
            change, self._shown = state.rename(None), state.word
            word = self._shown
        self._tell([change])
        return word

    def levels(self):
        """(pleasure, activity) as distances from the usual; (0, 0) while none is shown."""
        with self._lock:
            state = self._now()
            return (0.0, 0.0) if state is None else (state.x, state.activity())

    def reset(self, character=None):
        """Back to usual, for character or, without one, for each; her word follows when it is next read."""
        with self._lock:
            for cid, state in self._states.items():
                if character in (None, cid):
                    state.x = state.y = 0.0
                    state.habits, state.crowd = {}, [0.0, 0.0]

    def _now(self):
        """The state of the character on stage, brought to this moment; None without one. Under the lock."""
        cid = self._on_stage()
        if cid is None:
            return None
        now = self._clock()
        if cid not in self._states:
            self._states[cid] = _State(now, self._rng.uniform(0, math.tau), self._rng.uniform(*WAVE_PERIOD))
        self._states[cid].pass_to(now)
        return self._states[cid]

    def _tell(self, changes):
        for attrs in filter(None, changes):
            self._on_decision("mood.changed", attrs, secrets.token_hex(8))
