import copy
import math
import random
import threading
import time

from play.blackjack import ADVANCE, LAID_S, SETTLE_COUNT_S, SETTLE_IN_S, USER, Game, IllegalAction
from play.landlord import Landlord, Lobby
from play.seen import seen

LONE_TURN_S = 3.0
SETTLE_S = LAID_S + SETTLE_IN_S + SETTLE_COUNT_S
REVEAL_S = 11.5  # the decks lie open as a game of twenty-one begins; the game's own wait is in its scene config
AWAY_S = 600.0  # the user's turn, shop or results without a step of theirs
STEPS = {"lone": Game.advance, "settle": Game.end_summary, "computers": Game.computer_step,
         "computer": Landlord.computer}


class NoGame(LookupError):
    pass


class Table:
    """settle_left_s and reveal_left_s are None outside their phases."""

    def __init__(self, rng=None, timer=threading.Timer, clock=time.monotonic):
        self._rng = rng if rng is not None else random.Random()
        self._timer, self._clock = timer, clock
        self._lock = threading.Lock()
        self._steps = threading.Lock()  # one step of a game at a time, each game its own; taken before _lock
        self.game = None
        self._begun = False  # she sits: the game takes its steps
        self._reveal = False  # the opening shows the decks: nothing is drawn
        self._guests = []
        self.stepped = lambda body, rev: None  # after a step of the timers
        self.bought = lambda relic: None
        self.away = lambda game: None  # called with _steps held, so no step comes between the check and the leave
        self._timers = []
        self._deadlines = {}
        self._armed = 0

    def view(self):
        with self._lock:
            return self._body()

    def told(self):
        """What she knows of the game on it, for her model; "" without one."""
        with self._lock:
            return "" if self.game is None else seen(self.game, lambda: self._body()["game"])

    def start(self, kind=Game, guests=0, candidates=()):
        with self._lock:
            self.game, self._begun = None, False
            self._arm()
            # Draw once per match, including a rematch. A vacant seat is explicitly a computer.
            self._guests = self._rng.sample(candidates, min(guests, len(candidates)))
            self._guests += [None] * (guests - len(self._guests))
            self.game, self._steps = kind(self._rng), threading.Lock()
            self._reveal = isinstance(self.game, Game)
            return self._body(), self.game

    def begin(self, game):
        """None when game is no longer the current one."""
        with self._lock:
            if self.game is not game:
                return None
            # start() already invalidated the old timers. Seating does not change the deal
            # or invalidate an action made with the revision returned by the start route.
            self._begun = True
            self._arm(begin=True)
            return self._body(), self._armed

    def landlord(self, action, revision, cards):
        with self._steps, self._lock:
            game = self.game
            if not isinstance(game, Landlord) or game.turn != 0 or revision != self._armed:
                raise IllegalAction()
            game.step(action, cards)
            self._arm()
            return self._body(), self._armed

    def act(self, action):
        body, rev, _ = self._step(lambda game: game.advance() if action == ADVANCE else game.act(action))
        return body, rev

    def shop(self, action, slot=None, choice=None):
        body, rev, bought = self._step(lambda game: game.shop(action, slot, choice))
        for relic in bought:
            self.bought(relic)
        return body, rev

    def _step(self, step):
        with self._lock:
            game = self.game  # before the wait for a step under way: another game may begin meanwhile
            if game is None:
                raise NoGame()
            if not isinstance(game, Game):
                raise IllegalAction()
        with self._steps:
            with self._lock:
                if self.game is not game:
                    raise NoGame()
                if self._reveal:
                    raise IllegalAction("the decks are being shown")
            played = self._played(game, step)
            with self._lock:
                if self.game is not game:
                    raise NoGame()
                vars(game).update(played)
                self._arm()
                return self._body(), self._armed, game.bought

    def _played(self, game, step):
        """What game holds after step, which runs on a copy without _lock: a read or a leave need not wait while a
        computer thinks."""
        new = copy.deepcopy(game, {id(self._rng): self._rng})
        step(new)
        return vars(new)

    def leave(self, game=None):
        with self._lock:
            if self.game is not None and (game is None or self.game is game):
                self.game = None
                self._arm()
            return self._body(), self._armed

    def _arm(self, theirs=False, begin=False):
        """theirs: after a computer's shop step, which leaves the user's away wait running."""
        for timer in self._timers:
            timer.cancel()
        if not begin:
            self._armed += 1
        game, waits = self.game, {}
        if isinstance(game, Lobby):
            waits["away"] = AWAY_S
        elif isinstance(game, Landlord):
            waits = {"computer": 1.1} if game.winner is None and game.turn != 0 else {"away": AWAY_S}
        elif game is not None and game.summary:
            waits["settle"] = SETTLE_S + game.snapshot()["decide_s"]
        elif game is not None and game.phase == "shop":
            waits["away"], step = AWAY_S, game.next_step_s()
            if step is not None:
                waits["computers"] = step
        elif game is not None and game.phase == "game_over":
            waits["away"] = AWAY_S
        elif game is not None and self._reveal:
            waits = {"reveal": REVEAL_S} if self._begun else {}
        elif game is not None and (choosing := game.choosing()):
            waits = {"away": AWAY_S} if USER in choosing else {"lone": LONE_TURN_S}
        now = self._clock()
        held = {kind: at for kind, at in self._deadlines.items() if kind != "lone" and (theirs or kind != "away")}
        self._deadlines = {kind: min(held.get(kind, math.inf), now + seconds) for kind, seconds in waits.items()}
        self._timers = []
        for kind, deadline in self._deadlines.items():
            timer = self._timer(max(0.0, deadline - now), self._expire, args=(self._armed, kind))
            timer.daemon = True
            self._timers.append(timer)
            timer.start()

    def _expire(self, armed, kind):
        with self._steps:
            with self._lock:
                if armed != self._armed:
                    return
                game = self.game
                if kind == "reveal":
                    self._reveal = False
                    self._arm()
                    body, rev = self._body(), self._armed
            if kind == "reveal":
                self.stepped(body, rev)
                return
            if kind == "away":
                self.away(game)
                return
            played = self._played(game, STEPS[kind])
            with self._lock:
                if armed != self._armed:
                    return
                vars(game).update(played)
                self._deadlines.pop(kind)
                self._arm(theirs=kind == "computers")
                body, rev, bought = self._body(), self._armed, getattr(game, "bought", ())
        for relic in bought:
            self.bought(relic)
        self.stepped(body, rev)

    def _body(self):
        if self.game is None:
            return {"game": None}
        view = self.game.snapshot()
        if self._guests:
            view["guests"] = self._guests[:]
        if isinstance(self.game, Lobby):
            view["seated"] = self._begun
        if isinstance(self.game, (Lobby, Landlord)):
            return {"game": {**view, "revision": self._armed}}
        def left(kind):
            deadline = self._deadlines.get(kind)
            return None if deadline is None else round(max(0.0, deadline - self._clock()), 3)
        reveal = None
        # The opening tells the game's start, the step after it the deal.
        view["events"] = [e for e in view["events"] if (e["type"] == "game_start") == self._reveal]
        if self._reveal:
            view["legal_actions"] = []
            reveal = REVEAL_S if left("reveal") is None else left("reveal")
        return {"game": {**view, "settle_left_s": left("settle"), "reveal_left_s": reveal}}
