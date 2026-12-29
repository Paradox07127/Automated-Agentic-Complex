from pathlib import Path
import socket
import sys
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from models.capabilities import collect


def no_network(*_, **__):
    raise AssertionError("network call during collect")


def guard_network(test):
    for client, method in ((httpx.Client, "send"), (httpx.AsyncClient, "send"), (socket.socket, "connect")):
        test.enterContext(patch.object(client, method, no_network))


def voice(reason, state="unknown"):
    return NS(state=lambda: NS(state=state, reason=reason))


class CollectTest(unittest.TestCase):
    def test_shares_follow_saved_consent(self):
        guard_network(self)
        started = {"window_text": True, "screenshots": True, "typed_text": True}
        items = collect(NS(mouth=object(), character_agent=None, voice_speed=None,
                           speech=object(), muted=False, _speech_failed=None, _tts_last=None, voice=voice(None),
                           consent=NS(capabilities=lambda: started,
                                      snapshot=lambda: ({**started, "window_text": False}, 1))))["items"]
        self.assertEqual([(items[name]["state"], items[name]["reason"]) for name in ("share_screen_text", "share_typed_text")],
                         [("unavailable", "off"), ("configured", None)])
