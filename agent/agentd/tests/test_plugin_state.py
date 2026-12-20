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

    def test_usable(self):
        with running("light_ai", "voice", "coding_sessions", "motion_generation"):
            state = collect(server())["plugins"]
        self.assertEqual(state["light_ai"], {"running": True, "state": "usable", "requires_unmet": [],
                                             "account": {"ready": True, "error": None}, "services": {}})
        self.assertEqual(state["coding_sessions"]["account"], None)
        self.assertEqual(state["voice"]["state"], "usable")
        self.assertEqual(state["voice"]["services"], {"tts": {"state": "ready", "reason": None},
                                                      "tts_api": {"state": "unused", "reason": None},
                                                      "tts_openai": {"state": "unused", "reason": None},
                                                      "tts_breeze": {"state": "unused", "reason": None}})
        self.assertEqual(state["motion_generation"]["services"], {"motion": {"state": "configured", "reason": None}})
        self.assertEqual(state["motion_generation"]["state"], "usable")

    def test_a_missing_prerequisite(self):
        with running("daily_brief"):
            brief = collect(server())["plugins"]["daily_brief"]
        self.assertEqual((brief["state"], brief["requires_unmet"]), ("missing_prerequisite", ["screen_awareness"]))

    def test_either_prerequisite_is_enough(self):
        with running("harness_bridge", "personal_agent"):
            agent = collect(server())["plugins"]["personal_agent"]
        self.assertEqual((agent["state"], agent["requires_unmet"]), ("usable", []))
        with running("personal_agent"):
            agent = collect(server())["plugins"]["personal_agent"]
        self.assertEqual((agent["state"], agent["requires_unmet"]), ("missing_prerequisite", ["light_ai|harness_bridge"]))

    def test_collaboration_can_operate_without_a_chat_subscription(self):
        with running("screen_live", "computer_use"):
            status = collect(server(character_agent=None, live_key=NS(read=lambda: "live-only")))["plugins"]
            missing = collect(server(live_key=None))["plugins"]["computer_use"]
        self.assertEqual(status["computer_use"]["state"], "usable")
        self.assertEqual(missing["account"], {"source": "screen_live", "ready": False, "error": "missing_api_key"})
        self.assertFalse(status["personal_agent"]["running"])
        with running("light_ai", "screen_live", "computer_use"):
            control = collect(server(live_key=None))["plugins"]["computer_use"]
            self.assertEqual((control["state"], control["account"]["source"]), ("usable", "kernel"))

    def test_a_missing_account(self):
        with running("light_ai", "harness_bridge"):
            state = collect(server(character_agent=kernel("unavailable", "native_login_required")))["plugins"]
            missing = collect(server(character_agent=None))["plugins"]["harness_bridge"]
        self.assertEqual((state["harness_bridge"]["state"], state["harness_bridge"]["account"]),
                         ("missing_account", {"ready": False, "error": "native_login_required"}))
        self.assertEqual(state["light_ai"]["state"], "missing_account")
        self.assertEqual((missing["state"], missing["account"]),
                         ("missing_account", {"ready": False, "error": "character_runtime_unavailable"}))

    def test_the_card_game_needs_no_account(self):
        with running("card_game"):
            game = collect(server(character_agent=None))["plugins"]["card_game"]
        self.assertEqual((game["state"], game["account"]), ("usable", None))

    def test_live_uses_its_own_key_instead_of_the_chat_account(self):
        with running("screen_live"):
            absent = collect(server(live_key=NS(read=lambda: "")))["plugins"]["screen_live"]
            self.assertEqual(absent["state"], "missing_account")
            self.assertEqual(absent["account"]["error"], "missing_api_key")
            ready = collect(server(live_key=NS(read=lambda: "live-only"), character_agent=None))["plugins"]["screen_live"]
            self.assertEqual(ready["state"], "usable")
            self.assertNotIn("live-only", str(ready))

    def test_the_built_in_voice_engine_that_cannot_speak_is_a_missing_service(self):
        with running("voice"):
            state = collect(server(voice_kind="gsv_cpp", speech=None))["plugins"]["voice"]
        self.assertEqual(state["state"], "missing_service")
        self.assertEqual({found["state"] for found in state["services"].values()}, {"unused"})

    def test_a_missing_service(self):
        with running("voice", "motion_generation", "motion_capture"):
            state = collect(server(speech=None, motion=NS(service_url=None)))["plugins"]
        self.assertEqual(state["voice"]["state"], "missing_service")
        self.assertEqual(state["voice"]["services"]["tts"], {"state": "unavailable", "reason": "no_tts"})
        self.assertEqual((state["motion_generation"]["state"], state["motion_generation"]["services"]),
                         ("missing_service", {"motion": {"state": "unavailable", "reason": "no_service"}}))
        self.assertEqual((state["motion_capture"]["state"], state["motion_capture"]["services"]),
                         ("missing_service", {"mocap": {"state": "off", "reason": None}}))

    def test_usage_carries_the_daily_caps(self):
        with running():
            usage = collect(server())["usage"]
        self.assertEqual(usage, {**TODAY, "daily_budget_usd": 1.5, "daily_token_cap": 200_000})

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
