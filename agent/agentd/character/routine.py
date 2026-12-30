from collections import deque, namedtuple
import math
import random
import time

from observation.session_focus import ACCOMPANY, ATTEND

WINDOW_TOP = "window_top"
# kind: a Director.TICKED type, WINDOW_TOP for a sit on the front window; seat: what the chooser shows on her seat; activity: the chooser's, None for her default; duration: (least, most) seconds
Act = namedtuple("Act", "kind seat activity duration need sitting")
NEED_FLOOR = 0.3
RECENT = 6
REPEAT_PENALTY = 0.15
# past an activity's least time its end per second rises linearly to END_RATE / (most - least)
END_RATE = 6.0
ACTS = {"tea": Act("sit", "tea", None, (180.0, 480.0), "unrest", True),
        "read": Act("sit", "read", None, (180.0, 420.0), "boredom", True),
        "quiet_sit": Act("sit", "still", None, (90.0, 240.0), "unrest", True),
        WINDOW_TOP: Act(WINDOW_TOP, None, None, (90.0, 240.0), "boredom", True),
        "stretch": Act("idle", None, "relax", (90.0, 240.0), "comfort", False),
        "walk": Act("short_walk", None, None, (30.0, 120.0), "boredom", False),
        "observe": Act("observe", None, None, (90.0, 240.0), "social", False),
        "guard": Act("idle", None, None, (30.0, 90.0), "boredom", False)}
OWN_EYES = ("tea", "read")  # their clips move her eyes themselves, so she can look at no window
FILLER = "idle"
FILLER_ACT = Act("idle", None, None, (60.0, 150.0), None, False)
FILLER_SCORE = 0.2
SIT_TARGET = 0.45  # share of her time she sits
SHARE_TAU = 1800.0  # seconds over which the sitting share is averaged
SHARE_GAIN = 6.0
BASE = 0.3
# change per minute
BOREDOM_RATE, COMFORT_SEATED, COMFORT_STANDING, SOCIAL_RATE = 0.02, 0.05, -0.03, 0.015
DROWSY_RATE = 0.05  # per minute while she is tired, times how tired
FIDGET_AT, FIDGET_EASE = 0.3, 0.1
CALM = 3.0  # times as long are the waits for what she does of her own while the user must not be disturbed
NOD_RATE = 1.0  # the nod need's growth per minute the user types on; full, she nods along
# activity -> {need: weight}; unrest is 1 - comfort, tired is 1 - energy
DRIVES = {"tea": {"unrest": 0.6, "tired": 0.4, "boredom": 0.2}, "read": {"boredom": 0.6, "unrest": 0.3},
          "quiet_sit": {"unrest": 0.6, "tired": 0.6}, "window_top": {"boredom": 0.7, "energy": 0.3},
          "stretch": {"comfort": 0.8, "energy": 0.2},
          "walk": {"comfort": 0.6, "boredom": 0.4, "energy": 0.3}, "observe": {"social": 1.0},
          "guard": {"energy": 0.2}}
FOLLOW = {"tea": {"stretch": 1.5, "walk": 1.4, "read": 0.7, "quiet_sit": 0.7},
          "read": {"stretch": 1.5, "walk": 1.3, "tea": 0.8, "quiet_sit": 0.7},
          "quiet_sit": {"stretch": 1.5, "walk": 1.4, "tea": 0.8, "read": 0.8},
          "window_top": {"walk": 1.4, "stretch": 1.3, "observe": 1.2},
          "stretch": {"walk": 1.3, "observe": 1.2, "tea": 1.2},
          "walk": {"quiet_sit": 1.4, "tea": 1.3, "read": 1.3, "observe": 1.2},
          "observe": {"walk": 1.3},
          "guard": {"tea": 1.3, "stretch": 1.3, "quiet_sit": 1.2}}
NOVELTY = {"read": 0.3, "window_top": 0.35, "walk": 0.3, "guard": 0.3}
SOCIAL = {"observe": 0.5, "walk": 0.2, "guard": 0.1}
NIGHT = {"quiet_sit": 4.0, "tea": 2.6, "read": 2.6, "walk": 0.03, "window_top": 0.03,
         "stretch": 1.2, "guard": 0.0}
MORNING = {"tea": 0.5, "walk": 1.7, "stretch": 1.4, "observe": 1.6}  # 7-12
NOON = {"quiet_sit": 1.3, "tea": 1.2, "walk": 1.3, "observe": 1.3}  # 12-14
AFTERNOON = {"tea": 3.0, "read": 1.2, "walk": 1.3, "observe": 1.3}  # 14-17
EVENING = {"read": 1.5, "stretch": 1.3, "tea": 1.2, "guard": 0.6}  # 19-23
MATCH = {"reading": {"read": 2.0, "quiet_sit": 1.3, "observe": 1.2},
         "watching": {"tea": 2.0, "stretch": 1.5, "observe": 1.2, "walk": 0.7},
         "coding": {"quiet_sit": 1.5, "observe": 1.3, "read": 1.2},
         "gaming": {"guard": 3.0, "observe": 1.3},
         "typing": {"observe": 1.3, "quiet_sit": 1.2},
         "away": {"walk": 1.5, "window_top": 1.5, "read": 1.3, "tea": 1.3, "observe": 0.2}}
FAILED = {"observe": 1.8, "guard": 1.5}  # a command failed in what the user looks at
MUSIC = {"tea": 1.5, "stretch": 1.4, "quiet_sit": 1.3}
WORKING = {"quiet_sit": 1.4, "read": 1.2, "observe": 1.2, "guard": 1.3}
HAPPY = {"tea": 1.05, "quiet_sit": 0.9, "window_top": 1.1, "stretch": 1.15, "walk": 1.15, "observe": 1.15}
LEAN = {"happy": HAPPY, "delighted": HAPPY,  # her mood -> what it makes of an activity's score
        "pleased": {"quiet_sit": 0.95, "window_top": 1.05, "stretch": 1.05, "walk": 1.05, "observe": 1.05},
        "lively": {"tea": 0.9, "read": 0.9, "quiet_sit": 0.75, "window_top": 1.2, "stretch": 1.4, "walk": 1.45, "observe": 1.3,
                   "guard": 1.05},
        "lazy": {"tea": 1.2, "read": 1.05, "quiet_sit": 1.4, "window_top": 0.9, "stretch": 0.9, "walk": 0.75, "observe": 0.9},
        "down": {"tea": 1.15, "read": 1.05, "quiet_sit": 1.2, "walk": 0.9},
        "low": {"tea": 1.35, "read": 1.15, "quiet_sit": 1.45, "stretch": 1.1, "walk": 0.75}}
LEAN_LEAST, LEAN_MOST = 0.65, 1.45
TREAT_FOR = 900.0  # seconds a celebration's tea break stays on offer
BUSY = ACCOMPANY
NO_INTERRUPT = ("meeting", "fullscreen", "typing")
GUARD_TOOL_AFTER = 120.0  # seconds the focus session runs a tool without a break before she stands guard over it
GUARD_FOR = (30.0, 90.0)  # seconds a guard a tool run or a game raises lasts, uniform; one per tool run or game
FLY_AFTER = 150.0  # seconds the focus session has been busy without a break before she flies instead of thinks
FLY_LONGEST = 90.0  # seconds a fly lasts at most; one per busy run
SLEEP_AFTER = 600.0  # seconds the user is away before she sleeps
SLEEP_AFTER_TIRED = 300.0  # the same while she is tired
NIGHT_HOURS = (23, 7)  # local hours [from, to) in which any absence is enough for her to sleep
QUIET = 300.0  # seconds without key or mouse input that count as a quiet desk


def clamp(value):
    return max(0.0, min(1.0, value))


def energy(now):
    """0 to 1, by the local hour alone."""
    hour = time.localtime(now).tm_hour
    return 0.8 if 9 <= hour <= 18 else 0.6 if 19 <= hour <= 22 else 0.5 if 6 <= hour <= 8 else 0.3


def tired(now):
    return energy(now) < 0.5


def draw(rng, weights):
    point = rng.uniform(0, sum(weights.values()))
    for key, weight in weights.items():
        point -= weight
        if point < 0:
            break
    return key


def sleep_cause(now, away_s):
    """Why she sleeps now, absence or night, or None; away_s: seconds the user has been away, None while there."""
    if away_s is not None and away_s >= (SLEEP_AFTER_TIRED if tired(now) else SLEEP_AFTER):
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
    def __init__(self, rng=None):
        self.rng = rng or random.Random()
        self.needs = {"boredom": 0.3, "comfort": 0.6, "social": 0.3, "drowsy": 0.0, "nod": 0.0}
        self.share = SIT_TARGET
        # the activity she plays: {name, act, since, at, over, id: its behavior, end: clock time of the loop boundary it ends at}
        self.plan = None
        self._recent = deque(maxlen=RECENT)
        self._held = None
        self._raised = {}
        self._at = None
        self._treat = None  # clock time a celebration offered a tea break
        self._undo = None

    def pause(self, now):
        """No old plan or accumulated need for movement when she comes back."""
        self.end(now)
        self._at = None

    def advance(self, now, sitting, away=False, rate=1.0, typing=False):
        if self._at is not None and now > self._at:
            dt = min(now - self._at, 7200.0)
            minutes, keep = dt / 60, math.exp(-dt / SHARE_TAU)
            needs = self.needs
            needs["boredom"] = clamp(needs["boredom"] + BOREDOM_RATE * rate * minutes)
            needs["comfort"] = clamp(needs["comfort"] + (COMFORT_SEATED if sitting else COMFORT_STANDING) * minutes)
            if not away:
                needs["social"] = clamp(needs["social"] + SOCIAL_RATE * rate * minutes)
            if tired(now):
                needs["drowsy"] = clamp(needs["drowsy"] + DROWSY_RATE * (1.0 - energy(now)) * minutes)
            else:
                needs["drowsy"] = 0.0
            needs["nod"] = clamp(needs["nod"] + NOD_RATE * minutes) if typing else 0.0
            self.share = self.share * keep + (1.0 - keep) * float(sitting)
        self._at = now if self._at is None else max(self._at, now)

    def doing(self, now):
        """Whether her activity goes on; each call past its least time may end it (END_RATE)."""
        plan = self.plan
        if plan["over"]:
            return False
        least, most = (plan["since"] + seconds for seconds in plan["act"].duration)
        past = lambda at: max(0.0, at - least) ** 2  # noqa: E731
        if now >= most or now > least and self.rng.random() >= math.exp(
                -END_RATE * (past(now) - past(plan["at"])) / (2 * (most - least) ** 2)):
            plan["over"] = True
            return False
        plan["at"] = max(plan["at"], now)
        return True

    def urge(self, relaxing, calm=False):
        """The one-shot her needs call for now, yawn or fidget, or None."""
        needs = self.needs
        if needs["drowsy"] >= 1.0:
            return "yawn"
        if relaxing and needs["comfort"] < FIDGET_AT:
            needs["comfort"] = clamp(needs["comfort"] + FIDGET_EASE * (CALM if calm else 1.0))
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
        need = ACTS[name].need
        return (1.0 - self.needs["comfort"] if need == "unrest" else self.needs[need]) >= NEED_FLOOR

    def take(self, now, name, behavior_id):
        self.end(now)
        self._start(name, ACTS[name], now)
        self.plan["id"] = behavior_id

    def end(self, now):
        if self.plan is not None and now <= self.plan["since"]:
            self.withdraw()
        self.plan = None

    def withdraw(self):
        self.needs, recent, self._treat = self._undo
        self._recent, self.plan = deque(recent, maxlen=RECENT), None

    def after_celebration(self, now):
        self._treat = now

    def hard(self, now, facts, seated, offers, start=True):
        """The hard schedule's (activity, cause), None when the draw decides; start: a guard or fly may start."""
        state = facts["focus_state"]
        needs = facts.get("needs_user", False)
        if needs and self.plan is not None and self.plan["name"] == "guard":
            self.plan.update(over=True, end=now)
        busy = state in BUSY
        pick = None
        if facts.get("doing") != "gaming":
            self._raised.pop("gaming", None)
        if facts["pending"]:
            pick = "wait", "pending"
        elif facts["presence"] == "active" and not seated and not needs:
            pick = self._timed(now, facts, busy, offers, start)
        if pick is None and (busy or facts.get("focus") or facts.get("own_job")):
            pick = "think", "session_busy" if busy else "focus" if facts.get("focus") else "own_job"
        if pick is None and not needs and state not in ATTEND:
            cause = sleep_cause(now, facts["presence_s"] if facts["presence"] == "afk" else None)
            pick = cause and ("sleep", cause)
        if self._held is not None and (pick is None or pick[0] != self._held["name"]):
            self._held = None
        return pick

    def _timed(self, now, facts, busy, offers, start):
        """The guard or fly that holds, or that starts now when start, else None."""
        calm = not any(facts.get(k) for k in NO_INTERRUPT)
        gaming = facts.get("doing") == "gaming"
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
        tool = since is not None and now - since >= GUARD_TOOL_AFTER and calm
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
        self.plan = {"name": name, "act": act, "since": now, "at": now, "over": False, "id": None, "end": None}
        if name in ACTS:
            self._recent.append(name)
            self.needs["boredom"] = clamp(self.needs["boredom"] - NOVELTY.get(name, 0.0))
            self.needs["social"] = clamp(self.needs["social"] - SOCIAL.get(name, 0.0))

    def _scores(self, now, kinds, context):
        hour = time.localtime(now).tm_hour
        values = {**self.needs, "unrest": 1.0 - self.needs["comfort"], "energy": energy(now), "tired": 1.0 - energy(now)}
        match = MATCH.get(context["activity"], {})
        guard = context["guard"] and context["present"] and context["activity"] != "away" and not context["seated"]
        sit_factor = max(0.15, min(3.0, 1.0 + SHARE_GAIN * (SIT_TARGET - self.share)))
        follow = FOLLOW.get(self._recent[-1], {}) if self._recent else {}
        lean, likes = LEAN.get(context["mood"], {}), context["likes"]
        scores = {}
        for name, act in ACTS.items():
            if act.kind not in kinds or not self.wants(name) or name == "guard" and not guard \
                    or name in OWN_EYES and context["watch"]:
                continue
            score = BASE + sum(weight * values[need] for need, weight in DRIVES[name].items())
            score *= _hour_factor(name, hour) * match.get(name, 1.0)
            if context["working"]:
                score *= WORKING.get(name, 1.0)
            if context["failed"]:
                score *= FAILED.get(name, 1.0)
            if context["music"]:
                score *= MUSIC.get(name, 1.0)
            if act.sitting:
                score *= sit_factor
            score *= follow.get(name, 1.0)
            score -= REPEAT_PENALTY * self._recent.count(name)
            if score > 0:  # her mood and what she likes come after what decides whether she can do it at all
                scores[name] = score * max(LEAN_LEAST, min(LEAN_MOST, lean.get(name, 1.0) * likes.get(name, 1.0)))
        return scores
