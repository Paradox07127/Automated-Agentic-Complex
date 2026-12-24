import re
import secrets
import threading
from collections import OrderedDict

from infra import plugins

PLUGIN = "card_game"
ROOM, STATION, STAGE = "cardtable", "cards", "band"
KEPT = 32
OPEN_S = 40.0  # the shell puts away the table she still leaves first; each takes the renderer up to 15 s
REQUEST_ID = re.compile(r"^[0-9a-f]{16}$")


def valid_receipt(body):
    return REQUEST_ID.fullmatch(body["request_id"]) is not None and body["seq"] >= 1 \
        and len(body.get("reason") or "") <= 200


class Seat:
    def __init__(self, publish, trace, visible, *, hold, timer=threading.Timer):
        self.publish, self.trace, self.visible, self.hold = publish, trace, visible, hold
        self._timer = timer
        self._lock = threading.Lock()
        self._sent = OrderedDict()
        self._opened = None  # request_id of the open the table is under; None while it is closed
        self._confirmed = False
        self._deadline = None
        self.on_open = None

    def open_table(self, on_open=None):
        with self._lock:
            if self._opened is None and plugins.on(PLUGIN) and self.visible():
                self._opened = self._send({"open": ROOM, "station": STATION, "stage": STAGE}, "start")
                self._confirmed = False
                self.hold(True)
                self._deadline = self._timer(OPEN_S, self._expire, args=(self._opened,))
                self._deadline.daemon = True
                self._deadline.start()
            waiting = self._opened is not None and not self._confirmed
            if waiting:
                self.on_open = on_open
            return waiting

    def close_table(self, reason):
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
        return self._confirmed and plugins.on(PLUGIN)

    def receipt(self, body):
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
