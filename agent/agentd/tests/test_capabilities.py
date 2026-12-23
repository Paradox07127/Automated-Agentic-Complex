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


def voice(reason, state="unknown"):
    return NS(state=lambda: NS(state=state, reason=reason))


class CollectTest(unittest.TestCase):
    def setUp(self):
        guards = [patch.object(httpx.Client, "send", no_network), patch.object(httpx.AsyncClient, "send", no_network),
                  patch.object(socket.socket, "connect", no_network)]
        for guard in guards:
            guard.start()
            self.addCleanup(guard.stop)

    def test_shares_follow_saved_consent(self):
        started = {"window_text": True, "page_text": True, "screenshots": True, "typed_text": True}
        models = {"provider": "anthropic", "backends": {"anthropic": {"has_key": True}}, "error": None,
                  "chatgpt": {"active": None, "pending": False, "error": None, "profiles": []}}
        items = collect(NS(models=NS(public=lambda: models, llm_url=None), mouth=object(), character_agent=None, voice_speed=None,
                           speech=object(), muted=False, _speech_failed=None, _tts_last=None, voice=voice(None),
                           consent=NS(capabilities=lambda: started,
                                      snapshot=lambda: ({**started, "window_text": False}, 1))))["items"]
        self.assertEqual([(items[name]["state"], items[name]["reason"]) for name in ("share_window_text", "share_page_text")],
                         [("unavailable", "off"), ("configured", None)])


if __name__ == "__main__":
    unittest.main()
