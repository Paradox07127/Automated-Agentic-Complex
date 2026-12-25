from collections import OrderedDict
from concurrent.futures import Future
import secrets
import threading

KEPT = 32


class ShellRequests:
    """What agentd asks the shell to do: a `/feed` event with a request_id, which the shell answers at POST /shell/receipts."""

    def __init__(self, feed):
        self._feed, self._lock = feed, threading.Lock()
        self._asked = OrderedDict()  # request_id -> Future of its receipt

    def ask(self, event, body, wait_s):
        """The receipt, or None when none came within wait_s seconds."""
        request_id, answer = secrets.token_hex(8), Future()
        with self._lock:
            self._asked[request_id] = answer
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
            answer = self._asked.pop(body["request_id"], None)
        if answer is None:
            return False
        answer.set_result(body)
        return True
