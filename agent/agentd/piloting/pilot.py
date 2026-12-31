"""An outside program that drives her: it hears what the user says to her and answers in her place."""
import hashlib
import hmac
import logging
import queue
import secrets
import threading

from character_agent.harness.transport import HarnessError
from character_agent.presentation import PreparedReply
from fsutil import atomic_write_json
from infra.set_aside import load_json

LOG = logging.getLogger(__name__)
STOP_POLL = 0.05  # seconds
_DONE = object()


def quoting(quote, text):
    """text with the line it answers before it, for a program whose interface has no place for one."""
    return "".join(f"> {line}\n" for line in quote.splitlines()) + "\n" + text if quote else text


class Pilot:
    """ask() and cut() run under the daemon's locks: they only hand on what they are given."""

    whole = False  # a piece of its answer is a message of its own, said at once however short

    def __init__(self, name):
        self.name = name
        self.topic = None  # the conversation it answers in
        self._turns = {}  # turn id -> the queue of its answer
        self._cut = (None, None)  # the last turn the user cut, and what they had heard of it

    def ask(self, turn, text, source, quote):
        raise NotImplementedError

    def cut(self, turn, heard):
        """The user stopped it, or spoke over it. It can come again once more is known to have been heard."""

    def begin(self):
        """It drives her now."""

    def left(self):
        """It drives her no more."""

    def over(self, turn):
        """Whether the answer to that turn has ended without the program saying so. Asked while nothing comes."""
        return False

    def fail(self, turn, error):
        """That turn ends with error, an exception."""
        self.reply(turn, error)

    def reply(self, turn, text=None):
        """The next piece of its answer, None for its end. Whether that turn still waits for one."""
        pieces = self._turns.get(turn)
        if pieces is not None:
            pieces.put(_DONE if text is None else text)
        return pieces is not None

    def answer(self, line):
        """Runs as a line's prepare: gives its reply piece by piece as the program writes it."""
        pieces, said = queue.Queue(), []
        self._turns[line.line_id] = pieces
        try:
            quoted = line.trace.get("reply_to") or {}
            self.ask(line.line_id, line.text, line.source, quoted.get("text") if quoted.get("kind") == "turn" else None)
            while not line.stale():
                try:
                    piece = pieces.get(timeout=STOP_POLL)
                except queue.Empty:
                    if line.daemon.boarded is not self:
                        raise HarnessError("pilot_left") from None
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
            del self._turns[line.line_id]

    def was_cut(self, turn, heard):
        if self._cut != (turn, heard):
            self._cut = turn, heard
            self.cut(turn, heard)


class AllowedPilots:
    """The programs that may drive her without asking the user again, each by a key of its own."""

    def __init__(self, path):
        self.path, self._lock = path, threading.Lock()
        self._keys = load_json(path, LOG)[0] or {}  # name -> sha256 of the key

    def names(self):
        return sorted(self._keys)

    def fits(self, name, key):
        kept = self._keys.get(name)
        return kept is not None and hmac.compare_digest(kept, _digest(key))

    def allow(self, name):
        key = secrets.token_urlsafe(24)
        self._save({**self._keys, name: _digest(key)})
        return key

    def forget(self, name):
        self._save({kept: key for kept, key in self._keys.items() if kept != name})

    def _save(self, keys):
        with self._lock:
            atomic_write_json(self.path, keys)
            self._keys = keys


def _digest(key):
    return hashlib.sha256(key.encode()).hexdigest()
