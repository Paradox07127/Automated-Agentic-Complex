"""The game of twenty-one in progress between the user and the character: one at a time, kept in memory only."""
import random
import threading

from play.blackjack import ADVANCE, Game


class NoGame(LookupError):
    pass


class Table:
    """Holds the current Game; each method returns the {"game": snapshot or None} body. rng is for tests' seeds."""

    def __init__(self, rng=None):
        self._rng = rng if rng is not None else random.Random()
        self._lock = threading.Lock()
        self.game = None

    def view(self):
        with self._lock:
            return self._body()

    def start(self):
        with self._lock:
            self.game = Game(self._rng)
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
            return self._body()

    def leave(self):
        with self._lock:
            self.game = None
            return self._body()

    def _body(self):
        return {"game": None if self.game is None else self.game.snapshot()}
