"""Her seat at the card table: starting a game opens the table room in the renderer, leaving it, the game's end or her
hiding closes it. Each opening and closing reaches the shell as one /feed `room` event whose receipt
(POST /play/blackjack/receipts) says whether the renderer did it. From the opening until the close the table holds her
body. Kept in memory only, and only while card_game is on and she is shown."""
import re
import secrets
import threading
from collections import OrderedDict

from infra import plugins

PLUGIN = "card_game"
ROOM, STATION, STAGE = "cardtable", "cards", "band"  # the bundled table room, its seat station and how it is staged
KEPT = 32  # requests a late receipt can still answer
OPEN_S = 10.0  # the time the shell has to answer an open before the table closes again
REQUEST_ID = re.compile(r"^[0-9a-f]{16}$")


def valid_receipt(body):
    """{"request_id", "seq" of its feed event, "ok", "reason"?}"""
    return isinstance(body, dict) and isinstance(body.get("request_id"), str) \
        and REQUEST_ID.fullmatch(body["request_id"]) is not None and type(body.get("seq")) is int \
        and body["seq"] >= 1 and isinstance(body.get("ok"), bool) \
        and (body.get("reason") is None or isinstance(body["reason"], str) and len(body["reason"]) <= 200)


class Seat:
    def __init__(self, publish, trace, visible, enabled=lambda: plugins.on(PLUGIN), hold=lambda held: None,
                 timer=threading.Timer):
        """publish(data): one /feed `room` event. trace(attrs): one scene.room trace event. visible(): she is shown.
        hold(held): the table holds her body from now on (True) or no longer (False). timer has threading.Timer's
        signature, for tests."""
        self.publish, self.trace, self.visible, self.enabled, self.hold = publish, trace, visible, enabled, hold
        self._timer = timer
        self._lock = threading.Lock()
        self._sent = OrderedDict()  # request_ids a receipt can still answer
        self._opened = None  # request_id of the open the table is under; None while it is closed
        self._confirmed = False  # the renderer's receipt said that open took effect
        self._deadline = None  # the timer that closes the open its receipt has not answered in OPEN_S
        self.on_open = None  # on_open(ok), once: the open's receipt, or False for a close before it

    def open_table(self, on_open=None):
        """The table for a started game, once: nothing while it is open, the plug-in is off or she is hidden. True while
        the open waits for its receipt, sent now or before; on_open then hears it in place of any earlier start's."""
        with self._lock:
            if self._opened is None and self.enabled() and self.visible():
                self._opened, self._confirmed = self._send({"open": ROOM, "station": STATION, "stage": STAGE}, "start"), False
                self.hold(True)
                self._deadline = self._timer(OPEN_S, self._expire, args=(self._opened,))
                self._deadline.daemon = True
                self._deadline.start()
            waiting = self._opened is not None and not self._confirmed
            if waiting:
                self.on_open = on_open
            return waiting

    def close_table(self, reason):
        """reason: leave, game_end, hidden or timeout (an open its receipt did not answer in time); nothing while the
        table is closed."""
        self._close(reason, lambda: self._opened is not None)

    def _expire(self, request_id):
        self._close("timeout", lambda: self._opened == request_id and not self._confirmed)

    def _close(self, reason, due):
        with self._lock:
            if not due():
                return
            heard = self._heard()
            self._opened, self._confirmed = None, False
            self._deadline.cancel()
            self.hold(False)
            self._send({"close": True}, reason)
        if heard is not None:
            heard(False)

    def seated(self):
        """She sits at the open table, as the renderer's receipt confirmed."""
        return self._confirmed and self.enabled()

    def receipt(self, body):
        """The shell's receipt of a `room` event (valid_receipt's shape); True when it answers a request of this
        process not answered yet. A failed open leaves the table closed."""
        heard = None
        with self._lock:
            if self._sent.pop(body["request_id"], None) is None:
                return False
            if body["request_id"] == self._opened:
                self._deadline.cancel()
                heard = self._heard()
                if body["ok"]:
                    self._confirmed = True
                else:
                    self._opened = None
                    self.hold(False)
        if heard is not None:
            heard(body["ok"])
        return True

    def _heard(self):
        """on_open while the open waits for its receipt, taken so it is called once; else None."""
        if self._confirmed:
            return None
        heard, self.on_open = self.on_open, None
        return heard

    def _send(self, change, reason):
        request_id = secrets.token_hex(8)
        self._sent[request_id] = True
        while len(self._sent) > KEPT:
            self._sent.popitem(last=False)
        self.trace({"room": change.get("open"), "station": change.get("station"), "reason": reason,
                    "request_id": request_id})
        self.publish({"request_id": request_id, **change})
        return request_id
