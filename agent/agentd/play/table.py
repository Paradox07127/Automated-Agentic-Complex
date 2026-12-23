import random
import threading
import time

from play.blackjack import ADVANCE, CHOICE_S, SETTLE_COUNT_S, SETTLE_IN_S, USER, Game
from play.shop import SHOP_S

LONE_TURN_S = 3.0
SETTLE_S = SETTLE_IN_S + SETTLE_COUNT_S
WAITS = {"choice": (Game.time_out, "timeout"), "lone": (Game.advance, "turn"), "settle": (Game.end_summary, "turn"),
         "shop": (Game.shop_timeout, "timeout"), "her": (Game.character_step, "turn")}


class NoGame(LookupError):
    pass


class Table:
    """choice_left_s, settle_left_s and shop_left_s are None outside their phase."""

    def __init__(self, rng=None, timer=threading.Timer, clock=time.monotonic):
        self._rng = rng if rng is not None else random.Random()
        self._timer, self._clock = timer, clock
        self._lock = threading.Lock()
        self.game = None
        self.stepped = lambda body, cause, rev: None
        self.bought = lambda relic: None
        self._timers = []
        self._deadlines = {}
        self._armed = 0

    def view(self):
        with self._lock:
            return self._body()

    def start(self):
        with self._lock:
            self.game = None
            self._arm()
            self.game = Game(self._rng)
            return self._body(), self.game

    def begin(self, game):
        """None when game is no longer the current one."""
        with self._lock:
            if self.game is not game:
                return None
            self._arm()
            return self._body(), self._armed

    def act(self, action):
        with self._lock:
            self._game()
            if action == ADVANCE:
                self.game.advance()
            else:
                self.game.act(action)
            self._arm()
            return self._body(), self._armed

    def shop(self, action, slot=None, choice=None):
        with self._lock:
            self._game().shop(action, slot, choice)
            bought = self.game.bought
            self._arm()
            body, rev = self._body(), self._armed
        for relic in bought:
            self.bought(relic)
        return body, rev

    def leave(self, game=None):
        with self._lock:
            if self.game is not None and (game is None or self.game is game):
                self.game = None
                self._arm()
            return self._body(), self._armed

    def _game(self):
        if self.game is None:
            raise NoGame()
        return self.game

    def _arm(self):
        for timer in self._timers:
            timer.cancel()
        self._armed += 1
        game, waits = self.game, {}
        if game is not None and game.summary:
            waits["settle"] = SETTLE_S
        elif game is not None and game.phase == "shop":
            waits["shop"], step = SHOP_S, game.next_step_s()
            if step is not None:
                waits["her"] = step
        elif game is not None and (choosing := game.choosing()):
            waits = {"choice": CHOICE_S} if USER in choosing else {"lone": LONE_TURN_S}
        now, held = self._clock(), {} if "choice" in waits or "lone" in waits else self._deadlines
        self._deadlines = {kind: held.get(kind, now + seconds) for kind, seconds in waits.items()}
        self._timers = []
        for kind, deadline in self._deadlines.items():
            timer = self._timer(max(0.0, deadline - now), self._expire, args=(self._armed, kind))
            timer.daemon = True
            self._timers.append(timer)
            timer.start()

    def _expire(self, armed, kind):
        with self._lock:
            if armed != self._armed:
                return
            step, cause = WAITS[kind]
            if kind == "her":
                del self._deadlines["her"]
            step(self.game)
            bought = self.game.bought
            self._arm()
            body, rev = self._body(), self._armed
        for relic in bought:
            self.bought(relic)
        self.stepped(body, cause, rev)

    def _body(self):
        if self.game is None:
            return {"game": None}
        now = self._clock()
        left = {f"{kind}_left_s": round(max(0.0, self._deadlines[kind] - now), 3) if kind in self._deadlines else None
                for kind in ("choice", "settle", "shop")}
        return {"game": {**self.game.snapshot(), **left}}
