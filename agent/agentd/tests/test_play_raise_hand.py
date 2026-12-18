"""At the twenty-one table she raises a hand once at each of her draws and stands, through her package's action row."""
import json
from pathlib import Path
import random
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support
from api import play as play_api
from daemon.agentd_server import AgentdServer
from infra import plugins
from infra.secrets import MemorySecrets
from motion.performer import Performer
from motion.settings import MotionSettings
from play.director import RAISE_HAND
from play.shop import card
from play.table import Table
from test_play_director import Timers
from test_plugin_routes import request

CLIP = "A_actor_test_interact_sit_playcard"


def package(root, rows):
    """A package root whose animation/actions.json holds rows over the one raise-hand clip."""
    animation = Path(root) / "animation"
    animation.mkdir(parents=True)
    (animation / "actions.json").write_text(json.dumps({"actions": rows}), encoding="utf-8")
    (animation / "clip-catalog.json").write_text(json.dumps({"clips": [{"name": CLIP, "length": 2.666667}]}),
                                                 encoding="utf-8")
    return SimpleNamespace(root=Path(root), id="test", version="1.0.0", key=("test", "1.0.0", str(root), None))


class Now:
    """threading.Timer's shape, running its call at start."""
    def __init__(self, interval, fn, args=()):
        self.fn, self.args = fn, args

    def start(self):
        self.fn(*self.args)

    def cancel(self):
        pass


RAISE_ROW = {"id": RAISE_HAND, "section": "react", "clips": [CLIP], "default_enabled": False}


class PlayRaiseHandTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        server.card_table = Table(random.Random(7), timer=Timers())
        self.server = server
        self.addCleanup(server.server_close)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)
        self.offered, self.traced = [], []
        play_api.director(server, timer=Now)  # each later beat of a step plays at once
        play_api.seat(server).enabled = lambda: False  # no desktop table opens, so a game starts at once; she sits at stations here

    def performer(self, rows):
        pkg = package(self.state / "pkg", rows)
        self.server.motion = Performer(MotionSettings(self.state, MemorySecrets()), self.server.registry.publish_event,
                                       lambda: pkg, self.state / "cache", offer=self.offer,
                                       trace=lambda kind, trace_id, **fields: self.traced.append((kind, fields["attrs"])))

    def offer(self, spec):
        self.offered.append(spec)
        return True, None

    def call(self, method, path, body=None):
        return request(self.server, method, path, body)

    def seat(self, when=("play",)):
        """Reports a room scene with one station and stands her there, as the shell's receipt confirms it."""
        self.assertTrue(self.server.stations.report({"scene": "inn", "default": "cards", "stations": [
            {"id": "cards", "cameras": ["main"], "when": list(when), "side": "left"}]}))
        status, body = self.server.stations.name("cards")
        self.assertEqual(status, 200)
        self.assertTrue(self.server.stations.receipt({"request_id": body["request_id"], "seq": self.server.feed.seq,
                                                      "ok": True}))

    def raised(self):
        return [spec["action"]["id"] for spec in self.offered]

    def hit(self):
        """Starts a game, where she draws her forced card, and plays the user's first hit, on which she, holding one card,
        draws too."""
        self.assertEqual(self.call("POST", "/play/blackjack/start")[0], 200)
        status, body = self.call("POST", "/play/blackjack/act", {"action": "hit"})
        self.assertEqual(status, 200)
        self.assertEqual([e["forced"] for e in body["game"]["events"] if e["type"] == "draw" and e["side"] == "character"],
                         [False])

    def test_she_raises_a_hand_once_at_her_forced_card_and_once_when_she_draws(self):
        support.enable_plugins(self, "card_game", "scene_studio")
        self.performer([RAISE_ROW])
        self.seat()
        self.hit()
        self.assertEqual(self.raised(), [RAISE_HAND, RAISE_HAND])
        self.assertEqual(self.offered[0]["action"]["length_s"], 2.667)
        self.assertEqual([(kind, attrs["action_id"], attrs["group"]) for kind, attrs in self.traced],
                         [("motion.matched", RAISE_HAND, "card_game")] * 2)

    def test_nothing_is_raised_away_from_a_card_station(self):
        support.enable_plugins(self, "card_game", "scene_studio")
        self.performer([RAISE_ROW])
        self.hit()
        self.assertEqual(self.raised(), [])
        self.seat(when=("default",))
        self.hit()
        self.assertEqual(self.raised(), [])

    def test_a_turn_she_stands_raises_a_hand_too(self):
        support.enable_plugins(self, "card_game", "scene_studio")
        self.performer([RAISE_ROW])
        self.seat()
        self.call("POST", "/play/blackjack/start")
        self.offered.clear()
        game = self.server.card_table.game
        game._seats["character"].hand = [card(10, "spades"), card(8, "hearts")]
        _, body = self.call("POST", "/play/blackjack/act", {"action": "hit"})
        self.assertIn({"type": "stand", "side": "character", "timeout": False}, body["game"]["events"])
        self.assertEqual(self.raised(), [RAISE_HAND])

    def test_nothing_is_raised_with_the_plugin_off_without_a_game_hidden_or_without_the_row(self):
        self.performer([RAISE_ROW])
        support.enable_plugins(self, "card_game")
        self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "hit"}), (409, {"error": "no_game"}))
        self.call("POST", "/play/blackjack/start")
        with patch.dict(plugins.resolved, card_game=False):
            self.assertEqual(self.call("POST", "/play/blackjack/act", {"action": "hit"}),
                             (409, {"error": "plugin_off", "plugin": "card_game"}))
        self.assertEqual(self.raised(), [])
        with patch.dict(plugins.resolved, scene_studio=True):
            self.seat()
        self.server.avatar["visible"] = False
        self.hit()
        self.assertEqual(self.raised(), [])
        self.server.avatar["visible"] = True
        self.state = self.state / "other"
        self.performer([dict(RAISE_ROW, id="wave")])
        self.hit()
        self.assertEqual((self.raised(), self.traced), ([], []))


if __name__ == "__main__":
    unittest.main()
