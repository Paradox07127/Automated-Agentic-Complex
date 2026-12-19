"""protocol/plugins/plugins.json: gen_plugins.py refuses a bad manifest before it writes, naming the plug-in and field."""
import contextlib
import copy
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

PROTOCOL = Path(__file__).resolve().parents[2]
MANIFEST = json.loads((PROTOCOL / "plugins" / "plugins.json").read_text(encoding="utf-8"))
OUTPUTS = ("agent/agentd/infra/plugins_generated.py", "protocol/plugins/plugins.generated.mts")


def load():
    spec = importlib.util.spec_from_file_location("gen_plugins", PROTOCOL / "tools" / "gen_plugins.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def entry(manifest, plugin_id):
    return next(p for p in manifest if p["id"] == plugin_id)


class PluginManifestTest(unittest.TestCase):
    def write(self, manifest):
        """gen_plugins.py --write on `manifest` in a scratch tree: its exit code, its output, the files it wrote."""
        gen = load()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "protocol/plugins").mkdir(parents=True)
            (root / "protocol/plugins/plugins.json").write_text(json.dumps(manifest), encoding="utf-8")
            for name in OUTPUTS:
                (root / name).parent.mkdir(parents=True, exist_ok=True)
            out = io.StringIO()
            with mock.patch.object(gen, "ROOT", root), mock.patch.object(sys, "argv", ["gen_plugins.py", "--write"]), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                code = gen.main()
            return code, out.getvalue(), [name for name in OUTPUTS if (root / name).exists()]

    def refused(self, manifest, *texts):
        code, out, written = self.write(manifest)
        self.assertEqual((code, written), (1, []), out)
        for text in texts:
            self.assertIn(text, out)

    def test_the_manifest_is_written(self):
        code, out, written = self.write(MANIFEST)
        self.assertEqual((code, written), (0, list(OUTPUTS)), out)

    def test_an_unknown_field_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "daily_brief")["owner"] = "brief"
        entry(bad, "coding_sessions")["shell"]["windows"] = []
        self.refused(bad, "daily_brief: owner", "coding_sessions: shell.windows")

    def test_a_missing_field_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        del entry(bad, "screen_reading")["permissions"]
        del entry(bad, "computer_use")["web"]["settings"]
        self.refused(bad, "screen_reading: permissions", "computer_use: web.settings")

    def test_a_wrong_type_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "motion_capture")["default"] = "false"
        self.refused(bad, "motion_capture: default")

    def test_a_repeated_id_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        bad.append(copy.deepcopy(entry(bad, "external_access")))
        self.refused(bad, "external_access: id")

    def test_two_plug_ins_owning_one_resource_are_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "personal_agent")["web"]["settings"].append("perm.briefHour")
        entry(bad, "motion_capture")["required_services"].append("motion")
        self.refused(bad, "personal_agent: web.settings", "daily_brief", "motion_capture: required_services", "motion_generation")
    def test_an_unknown_requirement_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "daily_brief")["requires"] = ["screen_awareness|nope"]
        self.refused(bad, "daily_brief: requires: nope is not a plug-in")

    def test_a_plug_in_requiring_itself_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "personal_agent")["requires"] = ["light_ai|personal_agent"]
        self.refused(bad, "personal_agent: requires: light_ai|personal_agent names personal_agent itself")

    def test_an_unknown_cost_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "voice")["cost"] = "free"
        self.refused(bad, "voice: cost: free is not one of")

    def test_an_unknown_outbound_kind_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "screen_reading")["outbound"] = ["shot", "clipboard"]
        self.refused(bad, "screen_reading: outbound: clipboard is not one of")

    def test_either_of_two_plug_ins_may_be_required(self):
        good = copy.deepcopy(MANIFEST)
        entry(good, "daily_brief")["requires"] = ["screen_awareness|screen_reading"]
        self.assertEqual(load().problems(good), [])

    def test_shared_routes_and_subsystems_stay_allowed(self):
        shared = [p["id"] for p in MANIFEST if "/approvals" in p["agentd"]["routes"]]
        self.assertGreater(len(shared), 1)
        self.assertEqual(load().problems(MANIFEST), [])

    def test_dance_is_on_by_default_and_works_on_this_mac_alone(self):
        dance = entry(MANIFEST, "dance")
        self.assertEqual((dance["default"], dance["cost"], dance["outbound"], dance["agentd"]["routes"]), (True, "local", [], []))


if __name__ == "__main__":
    unittest.main()
