import random
import threading
import time

from play.blackjack import ADVANCE, SETTLE_COUNT_S, SETTLE_IN_S, USER, Game

LONE_TURN_S = 3.0
SETTLE_S = SETTLE_IN_S + SETTLE_COUNT_S
AWAY_S = 600.0  # the user's turn or shop without a step of theirs
STEPS = {"lone": Game.advance, "settle": Game.end_summary, "her": Game.character_step}


class NoGame(LookupError):
    pass


class Table:
    """settle_left_s is None outside its phase."""

    def __init__(self, rng=None, timer=threading.Timer, clock=time.monotonic):
        self._rng = rng if rng is not None else random.Random()
        self._timer, self._clock = timer, clock
        self._lock = threading.Lock()
        self.game = None
        self.stepped = lambda body, cause, rev: None
        self.bought = lambda relic: None
        self.away = lambda game: None  # called without the lock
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

    def _arm(self, hers=False):
        """hers: after her own step, which leaves the user's away wait running."""
        for timer in self._timers:
            timer.cancel()
        self._armed += 1
        game, waits = self.game, {}
        if game is not None and game.summary:
            waits["settle"] = SETTLE_S
        elif game is not None and game.phase == "shop":
            waits["away"], step = AWAY_S, game.next_step_s()
            if step is not None:
                waits["her"] = step
        elif game is not None and (choosing := game.choosing()):
            waits = {"away": AWAY_S} if USER in choosing else {"lone": LONE_TURN_S}
        now = self._clock()
        held = {kind: at for kind, at in self._deadlines.items() if kind != "lone" and (hers or kind != "away")}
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
            game = self.game
            if kind != "away":
                self._deadlines.pop(kind)
                STEPS[kind](game)
                bought = game.bought
                self._arm(hers=kind == "her")
                body, rev = self._body(), self._armed
        if kind == "away":
            self.away(game)
            return
        for relic in bought:
            self.bought(relic)
        self.stepped(body, "turn", rev)

    def _body(self):
        if self.game is None:
            return {"game": None}
        settle = self._deadlines.get("settle")
        left = None if settle is None else round(max(0.0, settle - self._clock()), 3)
        return {"game": {**self.game.snapshot(), "settle_left_s": left}}
