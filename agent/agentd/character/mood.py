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
    "splash": (.03, .10, "touch"), "splash_annoyed": (-.11, .08, "touch"),
    "tug": (0, .05, "touch"), "tug_annoyed": (-.035, .03, "touch"), "dressed": (.03, .02, "touch"),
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
HALF_UP, HALF_DOWN, HALF_ACTIVITY, HALF_HABIT, HALF_CROWD = 40 * 60.0, 15 * 60.0, 20 * 60.0, 30 * 60.0, 60 * 60.0  # half-lives, seconds
WAVE, WAVE_PERIOD = .08, (150 * 60.0, 240 * 60.0)  # the slow swing of her activity, and its period in seconds
SAD_FACE = 60.0  # seconds after what hurt her in which a low mood is on her face
SAME_TOUCH = 2.0  # seconds in which the renderer's word of a touch and the shell's click tell of one
TOUCHES = {"pat", "pinch"}
MUTED, OPEN = .8, 1.2  # outward below and above which another word shows
SHOWS_LESS, SHOWS_MORE = {"happy": "pleased", "low": "down"}, {"happy": "delighted"}
FRESH = 30 * 60.0  # seconds a model hears of what brought her mood about
FEELS = {"low": "You feel low right now", "down": "You feel a little low right now", "pleased": "You are in a good mood right now",
         "happy": "You feel happy right now", "delighted": "You feel very happy right now",
         "lively": "You feel full of energy right now", "lazy": "You feel relaxed and laid-back right now"}
# what brought it about, for a model: nothing said in a talk, and nothing that would put a low mood down to the user
WHY = {"pat": "the user just patted your head", "pinch": "the user just pinched your cheek", "drag": "the user just picked you up and moved you",
       "splash": "the user just sprayed you with water in play",
       "tug": "the user just pulled at something you wear", "dressed": "the user just put back on something you wear",
       "gift": "the user just gave you a gift", "back": "the user just came back", "done": "a task just finished well",
       "failed": "a task just failed", "game": "a card game with the user just ended"}
# said this way, or she brings the cause up in line after line
WHY_ASKED = "If asked why: {}. Otherwise say nothing of either; it is only heard in your tone."
# of a cause that Together.told tells of beside it
ABOVE = {"pat": "the pat on your head", "pinch": "the pinch of your cheek", "drag": "being picked up", "splash": "the water", "tug": "the pull at your clothes",
         "dressed": "the clothes that are back on", "gift": "the gift", "game": "the card game"}
WHY_ABOVE = "If asked why: {} told above. Otherwise it is only heard in your tone."
KEYS = 256  # how many of the latest are kept


@dataclass(frozen=True)
class Temper:
    """What her nature makes of what happens; 1 and 0 are the usual."""
    joy: float = 1.0  # the share of what is good
    hurt: float = 1.0  # the share of what is bad
    recover: float = 1.0  # how fast she returns to usual
    energy: float = 0.0  # her usual activity
    outward: float = 1.0  # how much of it shows; it moves no number
    reactions: dict = field(default_factory=dict)  # kind -> the emotion of her first face, None: hers to choose
    likes: dict = field(default_factory=dict)  # routine activity -> what it makes of its score

    def shown(self, pleasure):
        """The word that shows for that word of her pleasure."""
        return (SHOWS_LESS if self.outward < MUTED else SHOWS_MORE if self.outward > OPEN else {}).get(pleasure, pleasure)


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
    hurt_at: float = -math.inf  # when a bad one last counted
    cause: tuple = (None, 0.0)  # the last kind of WHY that led to the mood it left her in, and when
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
        if bad:
            self.hurt_at = self.at
        if abs(pleasure) > .01:
            self.crowd[bad] += 1
        room = (DOWN + self.x) / DOWN if bad else (UP - self.x) / UP
        self.x += max(-MOST, min(MOST, moved)) * max(0, min(1, room))
        self.y = max(LOWEST, min(HIGHEST, self.y + activity * share))

    def leads(self, kind):
        """Whether an event of that kind takes her towards the word she is at."""
        pleasure, activity, _ = EVENTS[kind]
        return {"low": pleasure < 0, "down": pleasure < 0, "pleased": pleasure > 0, "happy": pleasure > 0,
                "delighted": pleasure > 0, "lively": activity > 0, "lazy": activity < 0}.get(self.word, False)

    def rename(self, group):
        """The attrs of mood.changed when her word is another now, else None. group: of the event that changed it, None for the time."""
        def holds(word, entry):
            return entry * (STAY if word == self.pleasure else 1)
        x, activity, before = self.x, self.activity(), self.word
        self.pleasure = "happy" if x >= holds("happy", HAPPY) else "low" if x <= -holds("low", LOW) else \
            "pleased" if x >= holds("pleased", PLEASED) else "down" if x <= -holds("down", PLEASED) else "normal"
        self.word = self.temper.shown(self.pleasure) if self.pleasure != "normal" else \
            "lively" if activity >= AWAKE else "lazy" if activity <= -AWAKE else "normal"
        if self.cause[0] and not self.leads(self.cause[0]):
            self.cause = (None, 0.0)  # a mood that comes later has a cause of its own
        return None if self.word == before else \
            {"before": before, "after": self.word, "group": group, "x": round(x, 2), "y": round(activity, 2)}


class Mood:
    def __init__(self, on_stage, on_decision, clock=time.time, rng=random):
        """on_stage() -> the character who is shown, None while none is: then nothing changes and nothing is told."""
        self._on_stage, self._on_decision, self._clock, self._rng = on_stage, on_decision, clock, rng
        self._states = {}  # by character
        self._tempers = {}
        self._keys = deque(maxlen=KEYS)
        self._shown, self._shown_of = "normal", None  # the word last read, and whose
        self.on = True
        self._lock = threading.Lock()

    def switch(self, on):
        """Off, she is as usual whatever happens; on again, she starts from there."""
        with self._lock:
            if on != self.on:
                self.on, self._shown = on, "normal"
                self._states.clear()

    def felt(self, kind, strength=1, key=None, told=True, character=None):
        """Takes one of EVENTS; whether it is a new one, which while switched off changes nothing. key: names what happened, which
        counts once however often it is told. told: mood.changed may tell of it. character: whom it happened to, None for the one shown."""
        group = EVENTS[kind][2]
        with self._lock:
            state = self._now(character)
            if state is None or key is not None and (kind, key) in self._keys:
                return False
            if key is not None:
                self._keys.append((kind, key))
            counts = kind not in TOUCHES or state.at - state.touched.get(kind, -math.inf) >= SAME_TOUCH
            if counts:
                state.touched[kind] = state.at
            if not self.on:
                return counts
            changes = [state.rename(None)]
            if counts:
                state.take(kind, strength)
                change = state.rename(group)
                if told:
                    changes.append(change)
                if kind in WHY and state.leads(kind):
                    state.cause = (kind, state.at)
            self._shown = state.word
        self._tell(changes)
        return counts

    def take_temper(self, character, temper):
        """Another nature from now on. It leaves her mood as it is, and a word that only it changes is no mood.changed."""
        with self._lock:
            self._tempers[character] = temper
            if character != self._shown_of:
                self._shown = "normal"  # another character while none is shown
            if (state := self._states.get(character)) is not None:
                state.pass_to(self._clock())
                state.temper = temper
                state.rename(None)

    def temper(self):
        """Of the character on stage."""
        return self._tempers.get(self._on_stage(), Temper())

    def word(self):
        """What the contracts name her mood: low, down, normal, pleased, happy, delighted, lively or lazy."""
        return self._read()[0]

    def _read(self):
        """(her word, her state or None while switched off or not shown)"""
        with self._lock:
            state = self._now() if self.on else None
            if state is None:
                return self._shown, None
            change, self._shown = state.rename(None), state.word
            word = self._shown
        self._tell([change])
        return word, state

    def face(self):
        """The word her face shows: hers, but normal once a low one is SAD_FACE old."""
        word, state = self._read()
        return "normal" if state is not None and word in ("low", "down") and state.at - state.hurt_at >= SAD_FACE else word

    def feeling(self, above=()):
        """(her word, what a model is told of it): "" while she is as usual or not shown. above: the kinds told beside it."""
        word, state = self._read()
        if word not in FEELS or state is None:
            return word, ""
        why = self._why(state)
        return word, FEELS[word] + "." + (" " + (WHY_ABOVE.format(ABOVE[why]) if why in above else WHY_ASKED.format(WHY[why])) if why else "")

    def why(self):
        """The kind of WHY that brought about the mood she is in, None for none, an old one or something said in a talk."""
        with self._lock:
            state = self._now() if self.on else None
            return state and self._why(state)

    @staticmethod
    def _why(state):
        kind, at = state.cause
        return kind if kind and state.at - at <= FRESH and state.leads(kind) else None

    def numbers(self):
        """(pleasure, activity); None while switched off or not shown."""
        with self._lock:
            state = self._now() if self.on else None
            return state and (round(state.x, 2), round(state.activity(), 2))

    def words(self):
        """Every word the one on stage can come to."""
        temper = self.temper()
        return [*dict.fromkeys(map(temper.shown, ("low", "down", "normal", "pleased", "happy"))), "lively", "lazy"]

    def reset(self, character=None):
        """Back to usual, for character or, without one, for each; her word follows when it is next read."""
        with self._lock:
            if character in (None, self._shown_of):
                self._shown = "normal"
            for cid, state in self._states.items():
                if character in (None, cid):
                    state.x = state.y = 0.0
                    state.habits, state.crowd, state.cause = {}, [0.0, 0.0], (None, 0.0)
                    state.touched, state.hurt_at = {}, -math.inf

    def _now(self, character=None):
        """The state of the character on stage, brought to this moment; None without one, or when it is not character. Under the lock."""
        cid = self._on_stage()
        if cid is None or character not in (None, cid):
            return None
        self._shown_of = cid
        now = self._clock()
        if cid not in self._states:
            self._states[cid] = _State(now, self._rng.uniform(0, math.tau), self._rng.uniform(*WAVE_PERIOD), self._tempers.get(cid, Temper()))
        self._states[cid].pass_to(now)
        return self._states[cid]

    def _tell(self, changes):
        for attrs in filter(None, changes):
            self._on_decision("mood.changed", attrs, secrets.token_hex(8))
