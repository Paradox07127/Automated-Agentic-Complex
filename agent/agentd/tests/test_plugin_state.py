"""GET /plugins/state: each plug-in's switch and whether it can be used now, from agentd's existing state alone."""
from contextlib import contextmanager
from pathlib import Path
import socket
import sys
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from daemon.agentd_server import AgentdServer
from infra import plugins
from models.plugin_state import collect
from test_capabilities import no_network, voice
from test_plugin_routes import request

TODAY = {"calls": 3, "input_tokens": 1200, "output_tokens": 80, "cost_usd": 0.02, "estimated_usd": 0,
         "by_call": {"mouth": {"calls": 3}}, "by_channel": {}, "over_daily_cap": False}
LIMITS = {"daily_budget_usd": 1.5, "daily_token_cap": 200_000, "unpriced_usd_per_mtok": {"input": 3.0, "output": 15.0}}


def kernel(state="configured", reason=None):
    return NS(capability=lambda: {"state": state, "reason": reason})


def server(**overrides):
    fields = dict(character_agent=kernel(), usage=NS(today=lambda: dict(TODAY), limits=lambda: LIMITS),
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

    def test_every_plug_in_off(self):
        with running():
            state = collect(server())
        self.assertEqual(set(state["plugins"]), set(plugins.resolved))
        for entry in state["plugins"].values():
            self.assertEqual((entry["running"], entry["state"]), (False, "off"))
        self.assertIsInstance(state["at"], str)

    def test_a_missing_prerequisite(self):
        with running("daily_brief"):
            brief = collect(server())["plugins"]["daily_brief"]
        self.assertEqual((brief["state"], brief["requires_unmet"]), ("missing_prerequisite", ["screen_awareness"]))

    def test_live_uses_its_own_key_instead_of_the_chat_account(self):
        with running("screen_live"):
            absent = collect(server(live_key=NS(read=lambda: "")))["plugins"]["screen_live"]
            self.assertEqual(absent["state"], "missing_account")
            self.assertEqual(absent["account"]["error"], "missing_api_key")
            ready = collect(server(live_key=NS(read=lambda: "live-only"), character_agent=None))["plugins"]["screen_live"]
            self.assertEqual(ready["state"], "usable")
            self.assertNotIn("live-only", str(ready))

    def test_an_unavailable_voice_points_to_the_selected_service(self):
        with running("voice"):
            local = collect(server(voice_kind="gsv_cpp", speech=None))["plugins"]["voice"]
            remote = collect(server(voice_kind="breeze_api", speech=None))["plugins"]["voice"]
        self.assertEqual(local["state"], "missing_service")
        self.assertEqual({found["state"] for found in local["services"].values()}, {"unused"})
        self.assertEqual(remote["state"], "missing_service")
        self.assertEqual(remote["services"]["tts_breeze"]["state"], "unavailable")
        self.assertEqual(remote["services"]["tts"]["state"], "unused")

    def test_the_route_answers_with_every_plug_in_off(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            agentd = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        self.addCleanup(agentd.server_close)
        agentd.server_port = 48810
        agentd.usage = NS(today=lambda: dict(TODAY), limits=lambda: LIMITS)
        with running():
            status, body = request(agentd, "GET", "/plugins/state")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["plugins"]["light_ai"]["state"], "off")


if __name__ == "__main__":
    unittest.main()
