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
    fields = dict(character_agent=NS(engine=NS(capability=lambda route="chat": {"state": "configured", "reason": None})),
                  voice=voice(None), voice_kind="gsv_api", speech=object(), muted=False, _speech_failed=None,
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
        self.assertEqual((access["state"], access["unmet"]), ("missing_prerequisite", ["light_ai"]))
        # Its hot key asks through /say.
        with running("screen_reading"):
            reading = collect(server())["screen_reading"]
        self.assertEqual((reading["state"], reading["unmet"]), ("missing_prerequisite", ["light_ai"]))
        with running("screen_reading", "light_ai"):
            self.assertEqual(collect(server())["screen_reading"]["state"], "usable")

    def test_live_needs_a_key_or_a_chat_model_that_can_carry_it(self):
        with running("screen_live"):
            absent = collect(server(live_key=NS(read=lambda: ""), character_agent=None))["screen_live"]
            self.assertEqual(absent["state"], "missing_account")
            self.assertEqual(absent["account"]["error"], "missing_api_key")
            ready = collect(server(live_key=NS(read=lambda: "live-only"), character_agent=None))["screen_live"]
            self.assertEqual(ready["state"], "usable")
            self.assertNotIn("live-only", str(ready))
            engine = NS(capability=lambda route="chat": {"state": "configured", "reason": None}, config=lambda: {"backend": "claude"})
            chat = collect(server(live_key=NS(read=lambda: ""), character_agent=NS(engine=engine)))["screen_live"]
            self.assertEqual(chat["state"], "usable")

    def test_a_remote_voice_out_of_reach_is_a_missing_service(self):
        with running("voice"):
            self.assertEqual([collect(server(voice=voice("connect", state)))["voice"]["state"] for state in ("ready", "unreachable")],
                             ["usable", "missing_service"])

    def test_the_brief_needs_the_account_of_the_background_engine(self):
        ready, out = {"state": "configured", "reason": None}, {"state": "unavailable", "reason": "native_login_required"}
        for chat, background, brief, talk in ((ready, out, "missing_account", "usable"), (out, ready, "usable", "missing_account")):
            engine = NS(capability=lambda route="chat", at={"chat": chat, "job": chat, "background": background}: at[route])
            with self.subTest(brief=brief), running("daily_brief", "light_ai"):
                states = collect(server(character_agent=NS(engine=engine)))
                self.assertEqual((states["daily_brief"]["state"], states["light_ai"]["state"]), (brief, talk))
                self.assertEqual(states["daily_brief"]["account"]["error"], background["reason"])
