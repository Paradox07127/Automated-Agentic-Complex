"""The game of twenty-one in progress between the user and the character: one at a time, kept in memory only. The table
keeps a turn's time: a choice the user has not made within CHOICE_S stands, and a turn only the character still plays goes
on by itself after LONE_TURN_S; stepped(body, cause) hears each step taken so."""
import random
import threading
import time

from play.blackjack import ADVANCE, CHOICE_S, USER, Game

LONE_TURN_S = 3.0  # time for the reveal of her last draw before her next lone turn


class NoGame(LookupError):
    pass


class Table:
    """Holds the current Game; each method returns the {"game": snapshot or None} body, whose snapshot adds choice_left_s:
    the seconds left of the user's choice, None while the user does not choose. rng is for tests' seeds; timer has
    threading.Timer's signature and clock is time.monotonic's, for tests."""

    def __init__(self, rng=None, timer=threading.Timer, clock=time.monotonic):
        self._rng = rng if rng is not None else random.Random()
        self._timer, self._clock = timer, clock
        self._lock = threading.Lock()
        self.game = None
        self.stepped = lambda body, cause: None  # cause: timeout or turn
        self._pending = None  # the timer of the current turn
        self._deadline = None  # the clock at which the user's choice stands
        self._armed = 0  # counts the turns timed; a timer of an older one does nothing

    def view(self):
        with self._lock:
            return self._body()

    def start(self):
        with self._lock:
            self.game = Game(self._rng)
            self._arm()
            return self._body()

    def act(self, action):
        """Raises NoGame without a game, blackjack.IllegalAction for a step the game refuses; either leaves it as it was."""
        with self._lock:
            if self.game is None:
                raise NoGame()
            if action == ADVANCE:
                self.game.advance()
            else:
                self.game.act(action)
            self._arm()
            return self._body()

    def leave(self):
        with self._lock:
            self.game = None
            self._arm()
            return self._body()

    def _arm(self):
        if self._pending is not None:
            self._pending.cancel()
        self._pending = self._deadline = None
        self._armed += 1
        choosing = self.game.choosing() if self.game is not None else []
        if not choosing:
            return
        seconds = CHOICE_S if USER in choosing else LONE_TURN_S
        if USER in choosing:
            self._deadline = self._clock() + seconds
        self._pending = self._timer(seconds, self._expire, args=(self._armed,))
        self._pending.daemon = True
        self._pending.start()

    def _expire(self, armed):
        with self._lock:
            if armed != self._armed:
                return
            timed_out = USER in self.game.choosing()
            if timed_out:
                self.game.time_out()
            else:
                self.game.advance()
            self._arm()
            body = self._body()
        self.stepped(body, "timeout" if timed_out else "turn")

    def _body(self):
        if self.game is None:
            return {"game": None}
        left = None if self._deadline is None else round(max(0.0, self._deadline - self._clock()), 3)
        return {"game": {**self.game.snapshot(), "choice_left_s": left}}
