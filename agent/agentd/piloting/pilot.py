"""An outside program that drives her: it hears what the user says to her and answers in her place."""
import hashlib
import hmac
import queue
import secrets
import threading

from character_agent.harness.transport import HarnessError
from character_agent.presentation import PreparedReply
from piloting.bots import service
from piloting.saved import Saved

STOP_POLL = 0.05  # seconds
_DONE = object()


def quoting(quote, text):
    """text with the line it answers before it, for a program whose interface has no place for one."""
    return "".join(f"> {line}\n" for line in quote.splitlines()) + "\n" + text if quote else text


class _Turn:
    """What the program answers to one message of the user's."""

    def __init__(self):
        self.pieces = queue.Queue()
        self.state = "open"  # "ended" once its end is among the pieces, "left" when the program stopped driving her before that
        self.cut = lambda: False  # whether the user stopped it, which cut() tells only once its line has ended


class Pilot:
    """ask(), cut() and left() run under locks: they only hand on what they are given."""

    whole = False  # a piece of its answer is a message of its own, said at once however short

    def __init__(self, name, bot=None):
        """bot: what is saved of the user's bot, with its id; None for a program that came by itself."""
        self.name, self.bot = name, bot
        self.topic = None  # the conversation it answers in
        self._lock = threading.RLock()
        self._turns = {}  # turn id -> its _Turn, from when it is accepted until it is over or the program drives her no more
        self._cut = (None, None)  # the last turn the user cut, and what they had heard of it
        self._cut_apart = None  # the last unasked line of its own the user cut

    @property
    def talk(self):
        """Whose talk with the user its topic holds: a program is known by its name, a bot by its id while it is the same service."""
        return f"program {self.name}" if self.bot is None else f"bot {self.bot['id']} {service(self.bot)}"

    def connected(self):
        """Whether it still hears what it is told."""
        return True

    def ask(self, turn, text, source, quote):
        raise NotImplementedError

    def tap(self, count, region):
        """A click in its topic. Message-only bots have no such event and must not receive a made-up message."""

    def cut(self, turn, heard):
        """The user stopped it, or spoke over it. It can come again once more is known to have been heard."""

    def cut_apart(self, line_id):
        """The user stopped a line it had her say unasked."""

    def begin(self):
        """It drives her now."""

    def left(self):
        """It drives her no more: what it has not answered to its end stays so, and what it was not yet sent it does not get."""
        with self._lock:
            for turn in self._turns.values():
                if turn.state == "open":
                    turn.state = "left"
            self._turns.clear()

    def expect(self, turn):
        """The user's message of that turn is for it."""
        with self._lock:
            self._turns[turn] = _Turn()

    def wanted(self, turn):
        """Whether the user still waits for the answer to that turn."""
        with self._lock:
            asked = self._turns.get(turn)
            return asked is not None and not asked.cut()

    def over(self, turn):
        """Whether the answer to that turn has ended without the program saying so. Asked while nothing comes."""
        return False

    def fail(self, turn, error):
        """That turn ends with error, an exception."""
        self.reply(turn, error)

    def reply(self, turn, text=None):
        """The next piece of its answer, None for its end. Whether that turn still waited for one."""
        with self._lock:
            asked = self._turns.get(turn)
            if asked is None or asked.state != "open":
                return False
            asked.pieces.put(_DONE if text is None else text)
            if text is None or isinstance(text, Exception):
                asked.state = "ended"
            return True

    def answer(self, line):
        """Runs as a line's prepare: gives its reply piece by piece as the program writes it."""
        quoted, said, stale = line.trace.get("reply_to") or {}, [], line.stale()
        with self._lock:
            turn = self._turns.get(line.line_id)
            if turn is not None and not stale:
                turn.cut = line.is_set
                self.ask(line.line_id, line.text, line.source, quoted.get("text") if quoted.get("kind") == "turn" else None)
        try:
            while not line.stale():
                if turn is None or turn.state == "left":
                    raise HarnessError("pilot_left")
                try:
                    piece = turn.pieces.get(timeout=STOP_POLL)
                except queue.Empty:
                    if self.over(line.line_id):
                        break
                    continue
                if piece is _DONE:
                    break
                if isinstance(piece, Exception):
                    raise piece
                said.append(piece)
                line.answer.delta(piece)
                if self.whole:
                    line.answer.pause()
            return PreparedReply("".join(said))
        finally:
            self._turns.pop(line.line_id, None)

    def was_cut(self, turn, heard, *, apart=False):
        if apart:
            if self._cut_apart != turn:
                self._cut_apart = turn
                self.cut_apart(turn)
        elif self._cut != (turn, heard):
            self._cut = turn, heard
            self.cut(turn, heard)


class AllowedPilots(Saved):
    """The programs that may drive her without asking the user again, each by a key of its own: name -> sha256 of the key"""

    def names(self):
        return sorted(self._all())

    def fits(self, name, key):
        kept = self._all().get(name)
        return kept is not None and hmac.compare_digest(kept, _digest(key))

    def allow(self, name):
        key = secrets.token_urlsafe(24)
        with self._lock:
            self._write({**self._all(), name: _digest(key)})
        return key

    def forget(self, name, key=None):
        """key: only while it is the one that name has."""
        with self._lock:
            if key is not None and not self.fits(name, key):
                return
            self._write({kept: key for kept, key in self._all().items() if kept != name})


def _digest(key):
    return hashlib.sha256(key.encode()).hexdigest()
