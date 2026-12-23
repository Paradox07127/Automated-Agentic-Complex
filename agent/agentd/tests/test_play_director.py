"""The card table as the renderer gets it; start and Timers drive a game for the other card table tests."""
import unittest

import support  # noqa: F401
from play import blackjack as bj
from play.blackjack import CHARACTER
from play.director import table
from test_blackjack import Rigged
from test_plugin_routes import request


def start(server):
    """POST /play/blackjack/start and the shell's ok receipt of the table's open it sent, on which the game begins; the
    start's status and the game as GET /play/blackjack then has it."""
    status, body = request(server, "POST", "/play/blackjack/start")
    if status != 200:
        return status, body
    opens = [item["data"] for item in server.feed.since(0) if item["event"] == "room" and "open" in item["data"]]
    if opens:
        request(server, "POST", "/play/blackjack/receipts", {"request_id": opens[-1]["request_id"], "seq": opens[-1]["seq"],
                                                             "ok": True})
    return status, request(server, "GET", "/play/blackjack")[1]


class Timers:
    """threading.Timer's shape: each made timer waits until run()."""
    def __init__(self):
        self.made = []

    def __call__(self, interval, fn, args=()):
        timer = _Timer(interval, fn, args)
        self.made.append(timer)
        return timer

    def run(self):
        for timer in sorted(self.made, key=lambda t: t.interval):
            if timer.started and not timer.cancelled:
                timer.fn(*timer.args)


class _Timer:
    def __init__(self, interval, fn, args):
        self.interval, self.fn, self.args = interval, fn, args
        self.started = self.cancelled = False

    def start(self):
        self.started = True

    def cancel(self):
        self.cancelled = True


class TableTest(unittest.TestCase):
    def test_the_user_s_cards_keep_their_ids_when_she_gains_a_card(self):
        played = bj.Game(Rigged([10], [2]))
        first = played.snapshot()
        played._gain_relic(CHARACTER, "R24")
        played.act(bj.HIT)
        second = played.snapshot()
        self.assertIn("R24", [e.get("relic") for e in second["events"]])
        users = lambda data: {row["id"] for row in data["cards"] if row["place"] in ("deck_user", "hand_user")}
        last = max(n for n, e in enumerate(first["events"]) if e["type"] == "draw")
        self.assertEqual(users(table(first, last)), users(table(second, 0)))


if __name__ == "__main__":
    unittest.main()
