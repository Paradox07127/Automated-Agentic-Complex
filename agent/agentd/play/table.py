"""The game of twenty-one in progress between the user and the character: one at a time, kept in memory only. The table
keeps the game's time: a choice the user has not made within CHOICE_S takes its timeout, a turn only the character still
plays goes on by itself after LONE_TURN_S, a settled round's summary ends after SETTLE_S, the shop closes after SHOP_S,
and her shop steps come when the game says; stepped(body, cause) hears each step taken so, and bought(relic) each relic
she buys."""
import random
import threading
import time

from play.blackjack import ADVANCE, CHOICE_S, SETTLE_COUNT_S, SETTLE_IN_S, USER, Game
from play.shop import SHOP_S

LONE_TURN_S = 3.0  # time for the reveal of her last draw before her next lone turn
SETTLE_S = SETTLE_IN_S + SETTLE_COUNT_S


class NoGame(LookupError):
    pass


class Table:
    """Holds the current Game; each method returns the {"game": snapshot or None} body (begin, act and shop beside the
    step's rev, which grows with each step, start beside the Game it made), whose snapshot adds choice_left_s:
    the seconds left of the user's choice, None while the user does not choose, settle_left_s: the seconds left of a
    settled round's summary, None while none is up, and shop_left_s: the seconds left of the shop, None outside it. rng is for tests' seeds; timer has threading.Timer's signature and clock is
    time.monotonic's, for tests."""

    def __init__(self, rng=None, timer=threading.Timer, clock=time.monotonic):
        self._rng = rng if rng is not None else random.Random()
        self._timer, self._clock = timer, clock
        self._lock = threading.Lock()
        self.game = None
        self.stepped = lambda body, cause, rev: None  # cause: timeout or turn
        self.bought = lambda relic: None
        self._timers = []  # the timers of the current step
        self._deadline = None  # the clock at which the user's choice times out
        self._settle_deadline = None  # the clock at which the settled round's summary ends
        self._shop_deadline = None  # the clock at which the shop closes
        self._her_at = None  # the clock of her next shop step
        self._armed = 0  # counts the steps timed; a timer of an older one does nothing

    def view(self):
        with self._lock:
            return self._body()

    def start(self, begin=True):
        """begin False: the game's time starts only at begin(game)."""
        with self._lock:
            self.game = None
            self._arm()  # drops the timers of the game it replaces
            self.game = Game(self._rng)
            if begin:
                self._arm()
            return self._body(), self.game

    def begin(self, game):
        """Starts the time of game, started with begin False; None when it is no longer the current game."""
        with self._lock:
            if self.game is not game:
                return None
            self._arm()
            return self._body(), self._armed

    def act(self, action):
        """Raises NoGame without a game, blackjack.IllegalAction for a step the game refuses; either leaves it as it was."""
        with self._lock:
            self._game()
            if action == ADVANCE:
                self.game.advance()
            else:
                self.game.act(action)
            self._arm()
            return self._body(), self._armed

    def shop(self, action, slot=None, choice=None):
        """The user's shop step or pick (blackjack.Game.shop); raises as act does."""
        with self._lock:
            self._game().shop(action, slot, choice)
            bought = list(self.game.bought)
            self._arm()
            body, rev = self._body(), self._armed
        for relic in bought:
            self.bought(relic)
        return body, rev

    def leave(self, game=None):
        """Leaves the current game, or only game when given; beside the body, the rev of the step that left it, or the
        last rev when nothing was left."""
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
        self._timers, self._deadline = [], None
        self._armed += 1
        if self.game is None or self.game.phase != "shop":
            self._shop_deadline = self._her_at = None
        if self.game is None or not self.game.summary:
            self._settle_deadline = None
        if self.game is None:
            return
        now = self._clock()
        if self.game.summary:
            if self._settle_deadline is None:
                self._settle_deadline = now + SETTLE_S
            self._start(self._settle_deadline - now, "settle")
            return
        if self.game.phase == "shop":
            if self._shop_deadline is None:
                self._shop_deadline = now + SHOP_S
            self._start(self._shop_deadline - now, "shop")
            wait = self.game.next_step_s()
            if wait is None:
                self._her_at = None
                return
            if self._her_at is None:
                self._her_at = now + wait
            self._start(self._her_at - now, "her")
            return
        choosing = self.game.choosing()
        if not choosing:
            return
        if USER in choosing:
            self._deadline = now + CHOICE_S
        self._start(CHOICE_S if USER in choosing else LONE_TURN_S, "turn")

    def _start(self, seconds, kind):
        timer = self._timer(max(0.0, seconds), self._expire, args=(self._armed, kind))
        timer.daemon = True
        self._timers.append(timer)
        timer.start()

    def _expire(self, armed, kind):
        with self._lock:
            if armed != self._armed:
                return
            if kind == "shop":
                self.game.shop_timeout()
                cause = "timeout"
            elif kind == "settle":
                self.game.end_summary()
                cause = "turn"
            elif kind == "her":
                self._her_at = None
                self.game.character_step()
                cause = "turn"
            elif USER in self.game.choosing():
                self.game.time_out()
                cause = "timeout"
            else:
                self.game.advance()
                cause = "turn"
            bought = list(self.game.bought)
            self._arm()
            body, rev = self._body(), self._armed
        for relic in bought:
            self.bought(relic)
        self.stepped(body, cause, rev)

    def _body(self):
        if self.game is None:
            return {"game": None}
        now = self._clock()
        left = lambda deadline: None if deadline is None else round(max(0.0, deadline - now), 3)
        return {"game": {**self.game.snapshot(), "choice_left_s": left(self._deadline),
                         "settle_left_s": left(self._settle_deadline), "shop_left_s": left(self._shop_deadline)}}
