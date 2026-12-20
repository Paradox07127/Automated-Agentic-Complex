"""The real 200 bodies of the behavior, motion, mocap, live, play, plug-in and component routes fit the response schemas
their route_registry entries name."""
import json
from pathlib import Path
import shutil
import tempfile
import threading
import unittest
from unittest.mock import patch

import support
from daemon.agentd_server import AgentdServer
from infra.schema import problems
from infra.secrets import MemorySecrets
from mocap.service import MocapService
from mocap.settings import MocapSettings
from motion.chooser import MotionChooser
from route_registry import REGISTRY
import test_components_store
import test_live_routes
from test_motion_chooser import prefs_pack
import test_motion_generate
import test_motion_library
import test_motion_performer as motion_base
from test_play_director import start
import test_play_routes
from test_plugin_routes import request
import test_spatial
import test_user_plugins
from test_window_scene import COVER, scene

SCHEMAS = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "schemas"


def response_schema(method, template):
    [route] = [r for r in REGISTRY if r.method == method and template in (r.templates or (r.path,))]
    return json.loads((SCHEMAS / route.response).read_text(encoding="utf-8"))


class Fits:
    def fits(self, method, template, answer, status=200):
        """answer, (status, body), has status and a body that fits the response schema of method and template."""
        self.assertEqual(answer[0], status, answer[1])
        self.assertEqual([f"{path or '$'}: {what}" for path, what in problems(response_schema(method, template), answer[1])],
                         [], f"{method} {template}")
        return answer[1]


class ComponentsTest(Fits, unittest.TestCase):
    setUp = test_components_store.RoutesTest.setUp
    request = support.request

    def test_list_refresh_install_and_remove(self):
        self.fits("POST", "/components/refresh", self.request("POST", "/components/refresh"))
        self.fits("POST", "/components/install", self.request("POST", "/components/install",
                                                              {"id": "engine.gsv", "version": "1.0.0"}), 202)
        self.gate.set()
        support.until(self, lambda: self.request("GET", "/components")[1]["jobs"][0]["state"] == "done")
        body = self.fits("GET", "/components", self.request("GET", "/components"))
        self.assertTrue(body["store"]["installed"] and body["available"] and body["jobs"])
        self.fits("POST", "/components/remove", self.request("POST", "/components/remove", {"id": "engine.gsv"}))


class PlayTest(Fits, unittest.TestCase):
    setUp = test_play_routes.PlayRoutesTest.setUp
    call = test_play_routes.PlayRoutesTest.call
    expire = test_play_routes.PlayRoutesTest.expire

    def test_a_game_from_start_to_leave(self):
        support.enable_plugins(self, "card_game")
        self.fits("GET", "/play/blackjack", self.call("GET", "/play/blackjack"))
        self.fits("GET", "/play/blackjack", start(self.server))
        shopped = False
        for _ in range(2000):
            game = self.call("GET", "/play/blackjack")[1]["game"]
            if game["phase"] == "game_over" or shopped and game["round"] > 2:
                break
            if game["phase"] == "round_over":
                self.expire()
                continue
            if game["phase"] == "shop" or game["pending"] is not None:
                shopped = True
                body = {"action": "finish"} if game["pending"] is None else \
                    {"action": "pick", "choice": None if game["pending"]["kind"] in ("pack", "change") else
                     "keep" if game["pending"]["kind"] == "rewind" else 0}
                self.fits("POST", "/play/blackjack/shop", self.call("POST", "/play/blackjack/shop", body))
            else:
                action = "stand" if "stand" in game["legal_actions"] else game["legal_actions"][0]
                self.fits("POST", "/play/blackjack/act", self.call("POST", "/play/blackjack/act", {"action": action}))
        self.assertTrue(shopped)
        self.fits("POST", "/play/blackjack/leave", self.call("POST", "/play/blackjack/leave"))
        self.fits("POST", "/play/blackjack/start", self.call("POST", "/play/blackjack/start"))
        [opened] = [item["data"] for item in self.server.feed.since(0) if item["event"] == "room" and "open" in item["data"]][-1:]
        self.fits("POST", "/play/blackjack/receipts", self.call("POST", "/play/blackjack/receipts",
                                                                {"request_id": opened["request_id"], "seq": opened["seq"],
                                                                 "ok": True}))


class LiveTest(Fits, unittest.TestCase):
    setUp = test_live_routes.LiveRoutesTest.setUp
    open = test_live_routes.LiveRoutesTest.open
    provide = test_live_routes.LiveRoutesTest.provide
    request = test_live_routes.LiveRoutesTest.request
    visual_request = test_live_routes.LiveRoutesTest.visual_request

    def test_key_test_start_frame_invalidate_and_stop(self):
        support.enable_plugins(self, "screen_live")
        self.provide("scripted")
        self.fits("GET", "/live/key", self.request("GET", "/live/key"))
        self.fits("POST", "/live/key", self.request("POST", "/live/key", {"api_key": "fixture-only"}))
        self.fits("POST", "/live/key", self.request("POST", "/live/key", {"clear_key": True}))
        self.fits("GET", "/live/state", self.request("GET", "/live/state"))
        self.fits("POST", "/live/test", self.request("POST", "/live/test"))
        sid = self.fits("POST", "/live/start", self.request("POST", "/live/start"))["session_id"]
        capture = self.visual_request(sid)
        self.fits("GET", "/live/state", self.request("GET", "/live/state"))
        taken = self.fits("POST", "/live/frame", self.request("POST", "/live/frame",
                                                              test_live_routes.frame_body(1, session_id=sid, capture_id=capture)))
        self.assertTrue(taken["taken"])
        self.fits("POST", "/live/frame", self.request("POST", "/live/frame", test_live_routes.frame_body(2, session_id=sid, capture_id="gone")))
        self.fits("POST", "/live/invalidate", self.request("POST", "/live/invalidate",
                                                           {"session_id": sid, "seq": 3, "capture_id": capture}))
        self.fits("POST", "/live/stop", self.request("POST", "/live/stop"))
        self.fits("GET", "/live/state", self.request("GET", "/live/state"))


class MotionTest(Fits, motion_base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(motion_base.SERVICE)

    def test_settings_test_try_and_library(self):
        self.performer()
        self.fits("GET", "/motion/settings", self.request("GET", "/motion/settings"))
        self.fits("PUT", "/motion/settings", self.request("PUT", "/motion/settings", {"backend": "generated", "ambient": False}))
        self.fits("POST", "/motion/test", self.request("POST", "/motion/test", {"token": "draft"}))
        self.server.motion.service_url = None
        self.fits("POST", "/motion/test", self.request("POST", "/motion/test", {}))
        self.performer()
        motion_id = self.fits("POST", "/motions/try", self.request("POST", "/motions/try", {"prompt": "a person waves"}))["motion"]["id"]
        test_motion_library.seed(self.server.motion.tried, "a person bows")
        body = self.fits("GET", "/motions/library", self.request("GET", "/motions/library"))
        self.assertEqual(len(body["motions"]), 2)
        self.fits("PUT", "/motions/library/:motion_id", self.request("PUT", f"/motions/library/{motion_id}", {"kept": True}))
        replies = []
        asked = threading.Thread(target=lambda: replies.append(self.request("POST", f"/motions/library/{motion_id}/play")))
        asked.start()
        self.assertTrue(motion_base.wait_for(self.behaviors))
        [behavior] = self.behaviors()
        self.receipt(behavior, "rejected", "busy")
        asked.join(5)
        self.fits("POST", "/motions/library/:motion_id/play", replies[0])

    def test_a_host_request_is_taken(self):
        self.server.motion = motion_base.Performer(
            self.settings, self.server.registry.publish_event, lambda: motion_base.fixture_package(self.state / "pkg"),
            self.state / "cache", offer=self.server.spatial.offer, trace=self.trace,
            client=test_motion_generate.GeometryClient(self.clock), retarget=test_motion_generate.GeometryRetarget,
            clock=self.clock, service_url=motion_base.SERVICE_URL)
        self.fits("POST", "/motions/generate", self.request("POST", "/motions/generate", test_motion_generate.request()), 202)
        self.assertTrue(motion_base.wait_for(lambda: self.traced))


class MocapTest(Fits, unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self, "motion_capture")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 48810
        settings = MocapSettings(Path(tmp.name), MemorySecrets())
        self.server.mocap = MocapService(settings, lambda: None, Path(tmp.name) / "cache")

    def test_settings_health_and_live_stop_without_a_service(self):
        self.fits("GET", "/mocap/settings", request(self.server, "GET", "/mocap/settings"))
        self.fits("PUT", "/mocap/settings", request(self.server, "PUT", "/mocap/settings",
                                                    {"engine": "instant", "include_face": False, "token": "t"}))
        self.fits("GET", "/mocap/health", request(self.server, "GET", "/mocap/health"))
        self.fits("POST", "/mocap/live/stop", request(self.server, "POST", "/mocap/live/stop", {"stream_id": "cam"}))


class BehaviorTest(Fits, test_spatial.ServerCase):
    RECEIPT = {"behavior_id": "b-gone", "phase": "running", "reason": None, "at_ms": 1, "turn_generation": 0}

    def test_receipts_unit_states_capabilities_switches_and_window_scene(self):
        self.fits("POST", "/behavior/receipts", self.request("POST", "/behavior/receipts", self.RECEIPT))
        self.fits("POST", "/behavior/unit_states", self.request("POST", "/behavior/unit_states", {
            "behavior_id": "b-gone", "phase": "arrived", "at_ms": 1, "point": [10, 20.5]}))
        self.fits("PUT", "/behavior/capabilities", self.request("PUT", "/behavior/capabilities", {
            "character_id": self.server.character, "capabilities": {"sit": None, "climb_window_top": "motion_missing"}}))
        self.fits("PUT", "/behavior/switches", self.request("PUT", "/behavior/switches", {
            "stay_in_place": False, "sit_window_top": True, "hold_window_edge": True, "reduce_motion": False}))
        for seq, windows in enumerate(([], [COVER])):
            self.fits("POST", "/behavior/window_scene", self.request("POST", "/behavior/window_scene", {
                "session": "companion-1", "seq": seq, "scene": scene(windows)}))

    def test_motion_prefs(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.server.spatial.use_motion(MotionChooser(prefs_pack(root)))
        example = json.loads((SCHEMAS / "behavior-motion-prefs-request.json").read_text(encoding="utf-8"))["examples"][0]
        self.fits("PUT", "/behavior/motion_prefs", self.request("PUT", "/behavior/motion_prefs",
                                                                {**example, "character_id": self.server.character}))


class PluginsTest(Fits, test_user_plugins.Scratch):
    def setUp(self):
        super().setUp()
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        self.addCleanup(self.server.server_close)
        self.server.server_port = 48810
        self.server.user_plugins = self.store()

    def test_confirm_cancel_set_and_remove(self):
        for confirm in (False, True):
            status, staged = request(self.server, "POST", "/plugins/install",
                                     {"path": str(test_user_plugins.package(self.tmp / f"src{confirm}"))})
            self.assertEqual(status, 200, staged)
            self.fits("POST", "/plugins/install/:token",
                      request(self.server, "POST", f"/plugins/install/{staged['token']}", {"confirm": confirm}))
        self.fits("PUT", "/plugins/:plugin_id", request(self.server, "PUT", f"/plugins/{test_user_plugins.ID}",
                                                        {"on": False, "settings": {"target": "en"}}))
        self.fits("DELETE", "/plugins/:plugin_id", request(self.server, "DELETE", f"/plugins/{test_user_plugins.ID}"))


if __name__ == "__main__":
    unittest.main()
