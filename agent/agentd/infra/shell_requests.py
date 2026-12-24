from collections import OrderedDict
from concurrent.futures import Future
import secrets
import threading

KEPT = 32


class ShellRequests:
    """What agentd asks the shell to do: a `/feed` event with a request_id, which the shell answers at POST /shell/receipts."""

    def __init__(self, feed):
        self._feed, self._lock = feed, threading.Lock()
        self._asked = OrderedDict()  # request_id -> (Future of its receipt, what each receipt is given to)

    def ask(self, event, body, wait_s, took=lambda receipt: None):
        """The receipt, or None when none came within wait_s seconds; took also gets one that comes later."""
        request_id, answer = secrets.token_hex(8), Future()
        with self._lock:
            self._asked[request_id] = answer, took
            while len(self._asked) > KEPT:
                self._asked.popitem(last=False)
        asked = self._feed.publish(event, {"request_id": request_id, **body})
        try:
            return answer.result(wait_s)
        except TimeoutError:
            return None
        finally:
            # a shell that connects again later must not do what was answered as done or not done
            self._feed.redact(lambda item: None if item is asked else item)

    def receipt(self, body):
        """Whether it answers something asked."""
        with self._lock:
            answer, took = self._asked.pop(body["request_id"], (None, None))
        if answer is None:
            return False
        took(body)
        answer.set_result(body)
        return True
