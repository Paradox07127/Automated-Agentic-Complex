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
OUTPUTS = ("agent/agentd/infra/plugins_generated.py", "web/src/bridge/plugins.generated.ts",
           "app/electron/src/common/plugins.generated.ts")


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
        del entry(bad, "screen_reading")["version"]
        del entry(bad, "computer_use")["web"]["settings"]
        self.refused(bad, "screen_reading: version", "computer_use: web.settings")

    def test_a_wrong_type_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "motion_capture")["default"] = "false"
        self.refused(bad, "motion_capture: default")

    def test_a_repeated_id_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        bad.append(copy.deepcopy(entry(bad, "external_access")))
        self.refused(bad, "external_access: id")

    def test_a_dependency_on_no_plug_in_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "daily_brief")["dependencies"] = ["screen_awarenes"]
        self.refused(bad, "daily_brief: dependencies", "screen_awarenes")

    def test_a_dependency_cycle_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "motion_generation")["dependencies"] = ["motion_capture"]
        entry(bad, "motion_capture")["dependencies"] = ["motion_generation"]
        self.refused(bad, "motion_generation: dependencies", "motion_capture")

    def test_two_plug_ins_owning_one_resource_are_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "personal_agent")["web"]["pages"].append("overview")
        entry(bad, "motion_capture")["required_services"].append("motion")
        self.refused(bad, "personal_agent: web.pages", "daily_brief", "motion_capture: required_services", "motion_generation")

    def test_a_default_plug_in_on_one_off_by_default_is_named(self):
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "light_ai")["dependencies"] = ["screen_awareness"]
        self.refused(bad, "light_ai: dependencies", "screen_awareness")

    def test_shared_routes_and_subsystems_stay_allowed(self):
        shared = [p["id"] for p in MANIFEST if "/approvals" in p["agentd"]["routes"]]
        self.assertGreater(len(shared), 1)
        self.assertEqual(load().problems(MANIFEST), [])


if __name__ == "__main__":
    unittest.main()
