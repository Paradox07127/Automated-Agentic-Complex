"""The built-ins' state in GET /plugins: each plug-in's switch and whether it can be used now, from agentd's existing state
alone."""
from contextlib import contextmanager
from pathlib import Path
import socket
import sys
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra import plugins
from models.plugin_state import collect
from test_capabilities import no_network, voice


def server(**overrides):
    fields = dict(character_agent=NS(engine=NS(capability=lambda: {"state": "configured", "reason": None})),
                  voice=voice(None), voice_kind="gsv_remote", speech=object(), muted=False, _speech_failed=None,
                  _tts_last=None, motion=NS(service_url="http://127.0.0.1:1"), mocap=None)
    fields.update(overrides)
    return NS(**fields)


@contextmanager
def running(*ids):
    """Switches ids on and the rest off, then resolves them as agentd's startup does."""
    with patch.dict(plugins.switches), patch.dict(plugins.resolved):
        plugins.resolve(ids, set(plugins.DEFAULTS) - set(ids))
        yield


class PluginStateTest(unittest.TestCase):
    def setUp(self):
        guards = [patch.object(httpx.Client, "send", no_network), patch.object(httpx.AsyncClient, "send", no_network),
                  patch.object(socket.socket, "connect", no_network)]
        for guard in guards:
            guard.start()
            self.addCleanup(guard.stop)

    def test_a_missing_prerequisite(self):
        with running("external_access"):
            access = collect(server())["external_access"]
        self.assertEqual((access["state"], access["requires_unmet"]), ("missing_prerequisite", ["light_ai|harness_bridge"]))
        # Its hot key asks through /say, which only these two serve.
        with running("screen_reading"):
            reading = collect(server())["screen_reading"]
        self.assertEqual((reading["state"], reading["requires_unmet"]), ("missing_prerequisite", ["light_ai|harness_bridge"]))
        for caller in ("light_ai", "harness_bridge"):
            with self.subTest(caller=caller), running("screen_reading", caller):
                self.assertEqual(collect(server())["screen_reading"]["state"], "usable")

    def test_live_uses_its_own_key_instead_of_the_chat_account(self):
        with running("screen_live"):
            absent = collect(server(live_key=NS(read=lambda: "")))["screen_live"]
            self.assertEqual(absent["state"], "missing_account")
            self.assertEqual(absent["account"]["error"], "missing_api_key")
            ready = collect(server(live_key=NS(read=lambda: "live-only"), character_agent=None))["screen_live"]
            self.assertEqual(ready["state"], "usable")
            self.assertNotIn("live-only", str(ready))


if __name__ == "__main__":
    unittest.main()
