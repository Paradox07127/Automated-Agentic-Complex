from importlib import import_module
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from character.gate import Gate  # noqa: E402
from infra.store import open_store  # noqa: E402
from route_registry import REGISTRY, SERVER  # noqa: E402
import support  # noqa: E402


class ProactiveRoutesTest(unittest.TestCase):
    def test_every_route_names_one_function_that_exists(self):
        """A missing one, or one a class before it hides, shows only when the route is asked."""
        missing = [f"{route.method} {route.path}" for route in REGISTRY
                   if not callable(getattr(Handler if route.owner == SERVER else import_module(route.owner), route.action, None))]
        self.assertEqual(missing, [])
        names = [name for part in Handler.__bases__[1:] for name in vars(part) if not name.startswith("__")]
        self.assertEqual({name for name in names if names.count(name) > 1}, set())

    def test_proactive_settings_are_saved_and_only_the_ui_token_reaches_them(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as tmp:
            db = open_store(Path(tmp) / "agentd.sqlite")
            self.addCleanup(db.close)
            with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
                self.server = AgentdServer(("127.0.0.1", 48810), "hook-token", support.UI,
                                           events_token="events-token", gate=Gate(enabled=True, db=db))
            self.server.server_port = 48810
            try:
                ranges = [[22 * 60, 8 * 60], [12 * 60 + 30, 13 * 60]]
                stored = {"quiet_enabled": True, "quiet_ranges": ranges}
                self.assertEqual(support.fetch(self.server, "PUT", "/proactive/settings", stored), (200, stored))
                self.assertEqual(support.fetch(self.server, "PUT", "/proactive/settings", {"quiet_ranges": [[1440, 1]]})[0], 400)
                for token in (None, "hook-token", "events-token"):
                    self.assertEqual(support.fetch(self.server, "GET", "/proactive/settings", token=token)[0], 401)
                    self.assertEqual(support.fetch(self.server, "PUT", "/proactive/settings", {"quiet_enabled": False}, token=token)[0], 401)
                self.assertEqual(support.fetch(self.server, "GET", "/proactive/settings"), (200, stored))
                self.assertEqual(Gate(db=db).quiet_settings, (True, ranges))
            finally:
                self.server.server_close()


if __name__ == "__main__":
    unittest.main()
