import secrets
import threading
from collections import OrderedDict

from infra import plugins

PLUGIN = "card_game"
KEPT = 32
ANSWER_S = 40.0  # the shell puts away the table she still leaves first; each takes the renderer up to 15 s


class Seat:
    def __init__(self, publish, trace, visible, *, hold, timer=threading.Timer):
        self.publish, self.trace, self.visible, self.hold = publish, trace, visible, hold
        self._timer = timer
        self._lock = threading.Lock()
        self._sent = OrderedDict()
        self._opened = None  # request_id of the open the table is under; None while it is closed
        self._confirmed = False
        self._closing = None  # request_id of the close under way: her body is the table's until its receipt
        self._deadline = None
        self.on_open = None

    def open_table(self, on_open):
        """False when she sits already; else on_open hears whether she sat down, before this returns when she cannot."""
        with self._lock:
            refused = self._opened is None and not (plugins.on(PLUGIN) and self.visible())
            if self._opened is None and not refused:
                self._opened = self._send({"open": True}, "start")
                if self._closing is None:  # else she still leaves the table and is held for it
                    self.hold(True)
                self._wait(self._expire, self._opened)
            waiting = self._opened is not None and not self._confirmed
            if waiting:
                self.on_open = on_open
        if refused:
            on_open(False)
        return refused or waiting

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
            self._closing = self._send({"close": True}, reason)
            self._wait(self._unanswered, self._closing)
        if heard is not None:
            heard(False)

    def _unanswered(self, request_id):
        with self._lock:
            if self._closing == request_id:
                self._let_go()

    def _let_go(self):
        self._closing = None
        if self._opened is None:
            self._deadline.cancel()
            self.hold(False)

    def _wait(self, expired, request_id):
        if self._deadline is not None:
            self._deadline.cancel()
        self._deadline = self._timer(ANSWER_S, expired, args=(request_id,))
        self._deadline.daemon = True
        self._deadline.start()

    def seated(self):
        return self._confirmed and plugins.on(PLUGIN)

    def receipt(self, body):
        heard = None
        with self._lock:
            if self._sent.pop(body["request_id"], None) is None:
                return False
            if body["request_id"] == self._closing:
                self._let_go()
            elif body["request_id"] == self._opened:
                self._deadline.cancel()
                heard = self._heard()
                if body["ok"]:
                    self._confirmed = True
                else:
                    self._opened = None
                    if self._closing is None:
                        self.hold(False)
                    else:
                        self._wait(self._unanswered, self._closing)
        if heard is not None:
            heard(body["ok"])
        return True

    def _heard(self):
        """on_open while the open waits for its receipt, taken so it is called once; else None."""
        heard, self.on_open = self.on_open, None
        return heard

    def _send(self, change, reason):
        request_id = secrets.token_hex(8)
        self._sent[request_id] = True
        while len(self._sent) > KEPT:
            self._sent.popitem(last=False)
        self.trace({"open": "open" in change, "reason": reason, "request_id": request_id})
        self.publish({"request_id": request_id, **change})
        return request_id
