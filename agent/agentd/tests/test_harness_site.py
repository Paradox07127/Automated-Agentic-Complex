"""The harness.pi site reaches the Pi session and availability."""
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from character_agent.harness.registry import HARNESSES
from character_agent.integration import CharacterAgentController
from character_agent.services.settings import RuntimeSettings
from support import enable_plugins

PI_PACKAGE = "pi-runtime/node_modules/@earendil-works/pi-coding-agent/package.json"
# The official Node zip keeps node.exe at its root; the macOS tarball keeps bin/node.
NODE = "node/node.exe" if sys.platform == "win32" else "node/bin/node"


def pi_site(root):
    site = root / "pi site"
    node = site / NODE
    node.parent.mkdir(parents=True); node.write_text("#!/bin/sh\n", encoding="utf-8"); node.chmod(0o700)
    package = site / PI_PACKAGE
    package.parent.mkdir(parents=True); package.write_text("{}", encoding="utf-8")
    return site


class HarnessSiteConfigTests(unittest.TestCase):
    def test_pi_session_uses_only_the_pi_site(self):
        with tempfile.TemporaryDirectory() as tmp:
            site = pi_site(Path(tmp)).resolve()
            integration = SimpleNamespace(harness_sites={"harness.pi": str(site)},
                                          _pi_connection=lambda config: {"provider": "fixture", "auth_source": "api_key"},
                                          _credential=lambda config: "fixture-key",
                                          server=SimpleNamespace(models=SimpleNamespace(snapshot=lambda: {"backends": {}})))
            config = {"backend": "pi", "provider": "", "runtime_source": "bundled", "executable": None, "max_budget_usd": 1.0,
                      "pi_tool_approval": True, "unpriced_usd_per_mtok": {"input": 3.0, "output": 15.0}}
            common = {"state_dir": tmp, "model": "fixture", "native_tools": False}
            session = HARNESSES["pi"].session(integration, config, common, [])
            self.assertEqual((session.config.node, session.config.runtime_dir),
                             (str(site / NODE), str(site / "pi-runtime")))

    def controller(self, root, sites, rows):
        controller = CharacterAgentController.__new__(CharacterAgentController)
        controller.session_factory_override = None
        controller.harness_sites = sites
        controller.settings = RuntimeSettings(root)
        controller._auto_chosen = False
        controller.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {"runtimes": rows, "scanned_at": 0})
        # 「pi 账号与凭据」 gives pi a connection, so only a missing site takes pi away.
        controller._pi_route = lambda config: ({"provider": "fixture", "auth_source": "api_key"}, "fixture-key", "fixture")
        return controller

    def test_availability_follows_the_site_and_auto_selection_keeps_pi(self):
        enable_plugins(self, "harness_bridge")  # codex is a harness
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            codex = [{"backend": "codex", "runtime_source": "local_cli", "path": "/fixture/codex",
                      "entry_supported": True, "authenticated": True}]
            controller = self.controller(root, {"harness.pi": str(pi_site(root))}, codex)
            available = {row["id"]: row["available"] for row in controller.available_backends()}
            # acp follows the ACP agents on this machine, not the site.
            self.assertEqual({k: available[k] for k in ("pi", "codex")}, {"pi": True, "codex": True})
            self.assertTrue(controller._auto_select())
            self.assertEqual((controller.settings.snapshot()["backend"], controller.settings.snapshot()["runtime_source"]),
                             ("pi", "bundled"))
            empty = root / "empty"; empty.mkdir()
            self.assertFalse({row["id"]: row["available"] for row in
                              self.controller(root, {"harness.pi": str(empty)}, codex).available_backends()}["pi"])

    def test_without_pi_only_a_logged_in_local_codex_is_auto_selected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); empty = root / "empty"; empty.mkdir()
            row = {"backend": "codex", "runtime_source": "local_cli", "path": "/fixture/codex", "entry_supported": True}
            for authenticated, backend, source in ((True, "codex", "local"), (False, "pi", "bundled")):
                with self.subTest(authenticated=authenticated):
                    controller = self.controller(root, {"harness.pi": str(empty)}, [{**row, "authenticated": authenticated}])
                    controller._auto_select()
                    snapshot = controller.settings.snapshot()
                    self.assertEqual((snapshot["backend"], snapshot["runtime_source"]), (backend, source))


if __name__ == "__main__":
    unittest.main()
