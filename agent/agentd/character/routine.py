"""Her own day: the hard schedule (hard), else a draw among the activities whose need is up (choose)."""
from collections import deque, namedtuple
import math
import random
import time

from character.character_state import TIRED, clamp, energy_target
from observation.session_focus import ACCOMPANY, ATTEND

# kind: a Director.TICKED type; activity: the chooser's, None for her default; duration: (least, most) seconds
Act = namedtuple("Act", "kind variant activity duration need sitting")
NEED_FLOOR = 0.3  # an activity is on offer while the need that drives it is at least this
RECENT = 6  # activities she remembers for the repeat penalty
REPEAT_PENALTY = 0.15  # score taken off for each time an activity is among the recent ones
# past an activity's least time its end per second rises linearly to END_RATE / (most - least)
END_RATE = 6.0
ACTS = {"tea": Act("sit", "tea", None, (180.0, 480.0), "unrest", True),
        "read": Act("sit", "read", None, (180.0, 420.0), "boredom", True),
        "quiet_sit": Act("sit", "still", None, (90.0, 240.0), "unrest", True),
        "window_top": Act("climb_window_top", None, None, (90.0, 240.0), "boredom", True),
        "stretch": Act("idle", None, "relax", (90.0, 240.0), "comfort", False),
        "walk": Act("short_walk", None, None, (30.0, 120.0), "boredom", False),
        "observe": Act("observe", None, None, (90.0, 240.0), "social", False),
        "window_edge": Act("hold_window_edge", None, None, (90.0, 240.0), "social", False),
        "guard": Act("idle", None, None, (30.0, 90.0), "boredom", False)}  # hard() plays its guard while the plan holds
FILLER = "idle"  # she just stands about: always on offer at FILLER_SCORE, driven by no need, never remembered
FILLER_ACT = Act("idle", None, None, (60.0, 150.0), None, False)
FILLER_SCORE = 0.2
SIT_TARGET = 0.45  # share of her time she sits
SHARE_TAU = 1800.0  # seconds over which the sitting share is averaged
SHARE_GAIN = 6.0  # how hard a share off SIT_TARGET pushes the sitting activities' scores
BASE = 0.3
# change per minute
BOREDOM_RATE, COMFORT_SEATED, COMFORT_STANDING, SOCIAL_RATE = 0.02, 0.05, -0.03, 0.015
# per minute, times her tiredness, in YAWN_HOURS or while tired
DROWSY_RATE = 0.05
YAWN_HOURS = (23, 0, 1, 2, 3, 4)
FIDGET_AT, FIDGET_EASE = 0.3, 0.1  # comfort under which she fidgets as she relaxes, and what a fidget gives back
NOD_RATE = 1.0  # the nod need's growth per minute the user types on; full, she nods along
# activity -> {need: weight}; unrest is 1 - comfort, tired is 1 - energy
DRIVES = {"tea": {"unrest": 0.6, "tired": 0.4, "boredom": 0.2}, "read": {"boredom": 0.6, "unrest": 0.3},
          "quiet_sit": {"unrest": 0.6, "tired": 0.6}, "window_top": {"boredom": 0.7, "energy": 0.3},
          "stretch": {"comfort": 0.8, "energy": 0.2},
          "walk": {"comfort": 0.6, "boredom": 0.4, "energy": 0.3}, "observe": {"social": 1.0},
          "window_edge": {"social": 0.5, "boredom": 0.4}, "guard": {"energy": 0.2}}
# last activity -> {next activity: factor on its score}
FOLLOW = {"tea": {"stretch": 1.5, "walk": 1.4, "read": 0.7, "quiet_sit": 0.7},
          "read": {"stretch": 1.5, "walk": 1.3, "tea": 0.8, "quiet_sit": 0.7},
          "quiet_sit": {"stretch": 1.5, "walk": 1.4, "tea": 0.8, "read": 0.8},
          "window_top": {"walk": 1.4, "stretch": 1.3, "observe": 1.2},
          "stretch": {"walk": 1.3, "observe": 1.2, "tea": 1.2},
          "walk": {"quiet_sit": 1.4, "tea": 1.3, "read": 1.3, "observe": 1.2},
          "observe": {"walk": 1.3, "window_edge": 1.2},
          "window_edge": {"window_top": 1.5, "walk": 1.2},
          "guard": {"tea": 1.3, "stretch": 1.3, "quiet_sit": 1.2}}
NOVELTY = {"read": 0.3, "window_top": 0.35, "walk": 0.3, "guard": 0.3}  # boredom taken away as it starts
SOCIAL = {"observe": 0.5, "window_edge": 0.3, "walk": 0.2, "guard": 0.1}  # social need it meets as it starts
NIGHT = {"quiet_sit": 2.0, "tea": 1.3, "read": 1.3, "walk": 0.3, "window_top": 0.3, "window_edge": 0.5,
         "stretch": 0.6, "guard": 0.0}
MORNING = {"tea": 0.5, "walk": 1.3, "stretch": 1.4, "observe": 1.2}  # 7-12
NOON = {"quiet_sit": 1.3, "tea": 1.2}  # 12-14
AFTERNOON = {"tea": 3.0, "read": 1.2}  # 14-17
EVENING = {"read": 1.5, "stretch": 1.3, "tea": 1.2, "guard": 0.6}  # 19-23
# the user's ActivityContext activity -> how well each activity fits it
MATCH = {"reading": {"read": 2.0, "quiet_sit": 1.3, "observe": 1.2},
         "watching_video": {"tea": 2.0, "stretch": 1.5, "observe": 1.2, "walk": 0.7},
         "editing_code": {"quiet_sit": 1.5, "observe": 1.3, "read": 1.2},
         "comparing_sources": {"read": 1.5, "observe": 1.3}, "build_failed": {"observe": 1.8, "guard": 1.5},
         "waiting_approval": {"observe": 1.5}, "gaming": {"guard": 3.0, "observe": 1.3},
         "typing": {"observe": 1.3, "quiet_sit": 1.2},
         "away": {"walk": 1.5, "window_top": 1.5, "read": 1.3, "tea": 1.3, "observe": 0.2}}
MUSIC = {"tea": 1.5, "stretch": 1.4, "quiet_sit": 1.3}  # the front app plays music, no video
WORKING = {"quiet_sit": 1.4, "read": 1.2, "observe": 1.2, "guard": 1.3}  # one of her sessions is at work
TREAT_FOR = 900.0  # seconds a celebration's tea break stays on offer
BUSY = ACCOMPANY  # focus session states she thinks through
NO_INTERRUPT = ("meeting", "fullscreen", "typing")  # facts of the no-interrupt zone: no guard or fly starts there
GUARD_TOOL_AFTER = 120.0  # seconds the focus session runs a tool without a break before she stands guard over it
GUARD_FOR = (30.0, 90.0)  # seconds a guard a tool run or a game raises lasts, uniform; one per tool run or game
FLY_AFTER = 150.0  # seconds the focus session has been busy without a break before she flies instead of thinks
FLY_LONGEST = 90.0  # seconds a fly lasts at most; one per busy run
SLEEP_AFTER = 600.0  # seconds the user is away before she sleeps
SLEEP_AFTER_TIRED = 300.0  # the same while her energy is under TIRED
NIGHT_HOURS = (23, 7)  # local hours [from, to) in which any absence is enough for her to sleep
QUIET = 300.0  # seconds without key or mouse input that count as a quiet desk


def draw(rng, weights):
    """A key of weights by its weight; uniform(), as the tests' scripted RNG has no choices()."""
    point = rng.uniform(0, sum(weights.values()))
    for key, weight in weights.items():
        point -= weight
        if point < 0:
            break
    return key


def sleep_cause(now, away_s, energy):
    """Why she sleeps now, absence or night, or None; away_s: seconds the user has been away, None while there."""
    if away_s is not None and away_s >= (SLEEP_AFTER_TIRED if energy < TIRED else SLEEP_AFTER):
        return "absence"
    hour = time.localtime(now).tm_hour
    if (hour >= NIGHT_HOURS[0] or hour < NIGHT_HOURS[1]) and away_s is not None:
        return "night"
    return None


def _hour_factor(name, hour):
    if hour >= 23 or hour < 7:
        return NIGHT.get(name, 1.0)
    table = MORNING if hour < 12 else NOON if hour < 14 else AFTERNOON if hour < 17 else EVENING if hour >= 19 else {}
    return table.get(name, 1.0)


class Routine:
    def __init__(self, state=None, rng=None):
        self.state, self.rng = state, rng or random.Random()
        self.needs = {"boredom": 0.3, "comfort": 0.6, "social": 0.3, "drowsy": 0.0, "nod": 0.0}
        self.share = SIT_TARGET
        self.plan = None  # {name, act, since, at: the last doing() call, over: its time is up} of what she does now
        self._recent = deque(maxlen=RECENT)
        self._held = None  # {name, until, cause} of the guard or fly the hard schedule started, while it holds
        self._raised = {}  # cause (tool_run, gaming, fly) -> the run (a tool run, a game, a busy run) that raised one
        self._at = None
        self._treat = None  # clock time a celebration offered a tea break
        self._undo = None  # (needs, recent, treat) before the last activity started

    def advance(self, now, sitting, away=False, rate=1.0, typing=False):
        """rate: the interaction preset's need_rate; typing: the user types on, else her nod need starts over."""
        if self._at is not None and now > self._at:
            dt = min(now - self._at, 7200.0)
            minutes, keep = dt / 60, math.exp(-dt / SHARE_TAU)
            needs = self.needs
            needs["boredom"] = clamp(needs["boredom"] + BOREDOM_RATE * rate * minutes)
            needs["comfort"] = clamp(needs["comfort"] + (COMFORT_SEATED if sitting else COMFORT_STANDING) * minutes)
            if not away:
                needs["social"] = clamp(needs["social"] + SOCIAL_RATE * rate * minutes)
            energy = self._energy(now)
            if time.localtime(now).tm_hour in YAWN_HOURS or energy < TIRED:
                needs["drowsy"] = clamp(needs["drowsy"] + DROWSY_RATE * (1.0 - energy) * minutes)
            else:
                needs["drowsy"] = 0.0  # rested by day: no yawn left over from the night
            needs["nod"] = clamp(needs["nod"] + NOD_RATE * minutes) if typing else 0.0
            self.share = self.share * keep + (1.0 - keep) * float(sitting)
        self._at = now if self._at is None else max(self._at, now)

    def doing(self, now):
        """The activity she does now, or None; each call past its least time may end it (END_RATE)."""
        plan = self.plan
        if plan is None or plan["over"]:
            return None
        least, most = (plan["since"] + seconds for seconds in plan["act"].duration)
        past = lambda at: max(0.0, at - least) ** 2  # noqa: E731
        if now >= most or now > least and self.rng.random() >= math.exp(
                -END_RATE * (past(now) - past(plan["at"])) / (2 * (most - least) ** 2)):
            plan["over"] = True
            return None
        plan["at"] = max(plan["at"], now)
        return plan["name"]

    def over(self, name):
        """Whether activity name ran its time, as against one that gave way."""
        return self.plan is not None and self.plan["name"] == name and self.plan["over"]

    def urge(self, relaxing):
        """The one-shot her needs call for now, yawn or fidget, or None."""
        needs = self.needs
        if needs["drowsy"] >= 1.0:
            return "yawn"
        if relaxing and needs["comfort"] < FIDGET_AT:
            needs["comfort"] = clamp(needs["comfort"] + FIDGET_EASE)
            return "fidget"
        return None

    def urge_nod(self):
        full = self.needs["nod"] >= 1.0
        if full:
            self.needs["nod"] = 0.0
        return full

    def yawned(self):
        self.needs["drowsy"] = 0.0

    def wants(self, name):
        """Whether the need that drives activity name is up enough for it to start."""
        need = ACTS[name].need
        return (1.0 - self.needs["comfort"] if need == "unrest" else self.needs[need]) >= NEED_FLOOR

    def take(self, now, name):
        """Starts activity name out of turn."""
        self._start(name, ACTS[name], now)

    def end(self, now, name):
        """One that ends the moment it started never ran."""
        if self.plan is not None and self.plan["name"] == name:
            if now <= self.plan["since"]:
                self.withdraw(name)
            self.plan = None

    def withdraw(self, name):
        """Activity name never ran: her needs and recent ones are as before its draw."""
        if self.plan is not None and self.plan["name"] == name:
            self.needs, recent, self._treat = self._undo
            self._recent, self.plan = deque(recent, maxlen=RECENT), None

    def after_celebration(self, now):
        self._treat = now

    def hard(self, now, facts, seated, offers, start=True):
        """The hard schedule's (activity, cause), None when the draw decides; start: a guard or fly may start."""
        state = facts["focus_state"]
        needs = facts.get("needs_user", False)
        if needs and self.plan is not None and self.plan["name"] == "guard":
            self.plan = None
        busy = state in BUSY
        pick = None
        if facts.get("scene") != "gaming":
            self._raised.pop("gaming", None)
        if facts["pending"]:
            pick = "wait", "pending"
        elif facts["presence"] == "active" and not seated and not needs:
            pick = self._timed(now, facts, busy, offers, start)
        if pick is None and (busy or facts.get("focus") or facts.get("own_job")):
            pick = "think", "session_busy" if busy else "focus" if facts.get("focus") else "own_job"
        if pick is None and not needs and state not in ATTEND:
            cause = sleep_cause(now, facts["presence_s"] if facts["presence"] == "afk" else None, self._energy(now))
            pick = cause and ("sleep", cause)
        if self._held is not None and (pick is None or pick[0] != self._held["name"]):
            self._held = None
        return pick

    def _timed(self, now, facts, busy, offers, start):
        """The guard or fly that holds, or that starts now when start, else None."""
        calm = not any(facts.get(k) for k in NO_INTERRUPT)
        gaming = facts.get("scene") == "gaming"
        # a game shows fullscreen: its guard needs the rest of the zone calm
        game = gaming and not any(facts.get(k) for k in NO_INTERRUPT if k != "fullscreen")
        held = self._held
        if held is not None:
            if now < held["until"] and ((calm or game) if held["name"] == "guard" else (busy and calm)) \
                    and offers(held["name"]):
                return held["name"], held["cause"]
            self._held = None
        if self.plan is not None and self.plan["name"] == "guard" and not self.plan["over"] and calm \
                and offers("guard"):
            return "guard", "schedule"
        if not start:
            return None
        since = facts.get("tool_since")
        tool = since is not None and now - since >= GUARD_TOOL_AFTER and calm  # since is set only while a tool runs
        cause, run = ("gaming", True) if gaming else ("tool_run", since)
        if (game or tool) and offers("guard") and self._raised.get(cause) != run:
            self._raised[cause] = run
            self._held = {"name": "guard", "until": now + self.rng.uniform(*GUARD_FOR), "cause": cause}
            return "guard", cause
        since = facts["busy_since"]
        if busy and since is not None and now - since >= FLY_AFTER and calm and offers("fly") \
                and self._raised.get("fly") != since:
            self._raised["fly"] = since
            self._held = {"name": "fly", "until": now + FLY_LONGEST, "cause": "session_busy"}
            return "fly", "session_busy"
        return None

    def choose(self, now, kinds, context):
        """Starts and returns (name, Act, most seconds) of her next activity; None when nothing can start."""
        scores = self._scores(now, kinds, context)
        treat = self._treat is not None and now - self._treat <= TREAT_FOR
        if FILLER_ACT.kind in kinds:
            scores[FILLER] = FILLER_SCORE
        if treat and "tea" in scores:
            name = "tea"
        elif scores:
            name = draw(self.rng, scores)
        else:
            return None
        act = ACTS.get(name, FILLER_ACT)
        self._start(name, act, now)
        if name == "tea":
            self._treat = None
        return name, act, act.duration[1]

    def _start(self, name, act, now):
        self._undo = (dict(self.needs), list(self._recent), self._treat)
        self.plan = {"name": name, "act": act, "since": now, "at": now, "over": False}
        if name in ACTS:
            self._recent.append(name)
            self.needs["boredom"] = clamp(self.needs["boredom"] - NOVELTY.get(name, 0.0))
            self.needs["social"] = clamp(self.needs["social"] - SOCIAL.get(name, 0.0))

    def _energy(self, now):
        return energy_target(time.localtime(now).tm_hour) if self.state is None else self.state.snapshot()["energy"]

    def _scores(self, now, kinds, context):
        hour = time.localtime(now).tm_hour
        energy = self._energy(now)
        values = {**self.needs, "unrest": 1.0 - self.needs["comfort"], "energy": energy, "tired": 1.0 - energy}
        match = MATCH.get(context["activity"], {})
        guard = context["guard"] and context["present"] and context["activity"] != "away" and not context["seated"]
        sit_factor = max(0.15, min(3.0, 1.0 + SHARE_GAIN * (SIT_TARGET - self.share)))
        follow = FOLLOW.get(self._recent[-1], {}) if self._recent else {}
        scores = {}
        for name, act in ACTS.items():
            if act.kind not in kinds or not self.wants(name) or name == "guard" and not guard:
                continue
            score = BASE + sum(weight * values[need] for need, weight in DRIVES[name].items())
            score *= _hour_factor(name, hour) * match.get(name, 1.0)
            if context["working"]:
                score *= WORKING.get(name, 1.0)
            if context["music"]:
                score *= MUSIC.get(name, 1.0)
            if act.sitting:
                score *= sit_factor
            if self.state is not None:
                score *= self.state.weights([act.kind])[0]
            score *= follow.get(name, 1.0)
            score -= REPEAT_PENALTY * self._recent.count(name)
            if score > 0:
                scores[name] = score
        return scores
