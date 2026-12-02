import importlib
import unittest
import unittest.mock

import support

from api.handler import Handler  # noqa: E402
from character_agent.routes import task_understanding_http  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from route_registry import REGISTRY, SERVER  # noqa: E402

HOOK, UI = "hook-token", "ui-token"


class RouteDispatchTest(unittest.TestCase):
    def test_every_route_owner_resolves(self):
        for route in REGISTRY:
            with self.subTest(method=route.method, path=str(route.path), owner=route.owner):
                if route.owner == SERVER:
                    self.assertTrue(callable(getattr(Handler, route.action, None)), route.action)
                else:
                    self.assertIsNone(route.action)
                    self.assertTrue(callable(getattr(importlib.import_module(route.owner), "route", None)))


class OwnerDeclinesTest(unittest.TestCase):
    """An owner's route() that declines a path the registry matched."""
    request = support.request
    path = "/task-understanding/hyp-1/correct"

    def setUp(self):
        support.enable_plugins(self, "screen_awareness")
        decline = unittest.mock.patch.object(task_understanding_http, "route", return_value=False)
        decline.start()
        self.addCleanup(decline.stop)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.thread = support.serve_in_thread(self.server)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def test_declined_path_answers_not_found(self):
        self.assertEqual(self.request("POST", self.path, {"revision": 1}), (404, {"error": "not_found"}))

    def test_declined_path_answers_resetting_while_resetting(self):
        self.server.resetting = True
        self.assertEqual(self.request("POST", self.path, {"revision": 1}), (503, {"error": "resetting"}))

    def test_mutating_owner_route_syncs_privacy_before_dispatch(self):
        seen = []
        with unittest.mock.patch.object(self.server, "sync_privacy", side_effect=lambda: seen.append("sync")):
            self.assertEqual(self.request("POST", self.path, {"revision": 1}), (404, {"error": "not_found"}))
        self.assertEqual(seen, ["sync"])


if __name__ == "__main__":
    unittest.main()
