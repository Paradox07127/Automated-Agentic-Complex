import json
from pathlib import Path
import unittest

from validate import check_component, check_lock

HERE = Path(__file__).resolve().parent


def read(name):
    return json.loads((HERE / "examples" / name).read_text(encoding="utf-8"))


class ExamplesTest(unittest.TestCase):
    def test_valid_components(self):
        for name in ("ok-agentd.component.json", "ok-characters.aster.component.json",
                     "ok-host.component.json", "ok-renderer.component.json"):
            with self.subTest(name):
                self.assertIsNone(check_component(read(name)))

    def test_invalid_examples_are_refused(self):
        names = sorted(path.name for path in (HERE / "examples").glob("bad-*.json"))
        for name in names:
            doc = read(name)
            check = check_lock if doc["schema"] == "endfield-composition/v1" else check_component
            with self.subTest(name):
                self.assertIsNotNone(check(doc))


if __name__ == "__main__":
    unittest.main()
