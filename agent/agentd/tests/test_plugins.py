"""infra.plugins: a plug-in runs only when its switch is on and every prerequisite runs."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra import plugins  # noqa: E402


class ResolveTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(plugins.resolve, [], [])

    def test_a_plug_in_whose_prerequisite_is_off_does_not_run(self):
        plugins.resolve(["external_access"], ["light_ai", "harness_bridge"])
        self.assertFalse(plugins.on("external_access"))
        self.assertTrue(plugins.switched("external_access"))
        plugins.resolve(["external_access", "light_ai"], [])
        self.assertTrue(plugins.on("external_access"))

    def test_either_part_of_a_prerequisite_is_enough(self):
        for part in ("light_ai", "harness_bridge"):
            with self.subTest(part=part):
                plugins.resolve(["personal_agent", part], {"light_ai", "harness_bridge"} - {part})
                self.assertTrue(plugins.on("personal_agent"))
        plugins.resolve(["personal_agent"], ["light_ai", "harness_bridge"])
        self.assertFalse(plugins.on("personal_agent"))
        self.assertTrue(plugins.switched("personal_agent"))


if __name__ == "__main__":
    unittest.main()
