"""C12 platform-helper examples and ops.json (protocol/C12-platform-helper)."""
from pathlib import Path
import json
import re
import sys
import unittest

C12 = Path(__file__).resolve().parents[2] / "C12-platform-helper"
sys.path.insert(0, str(C12))

from validate import check, check_spec, load_spec  # noqa: E402



def read(path):
    return path.read_text(encoding="utf-8").splitlines(keepends=True)


class C12Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = load_spec()

    def test_spec_is_consistent(self):
        self.assertIsNone(check_spec(self.spec))

    def test_valid_examples_pass(self):
        paths = sorted(C12.glob("examples/ok-*.ndjson"))
        for path in paths:
            with self.subTest(path.name):
                self.assertIsNone(check(read(path), self.spec))

    def test_invalid_examples_are_refused(self):
        names = sorted(p.name for p in C12.glob("examples/bad-*.ndjson"))
        for name in names:
            with self.subTest(name):
                err = check(read(C12 / "examples" / name), self.spec)
                self.assertIsNotNone(err)

    def test_secure_names_follow_the_keywords_and_cover_each(self):
        keywords = self.spec["secure_keywords"]
        cases = json.loads((C12 / "examples" / "secure-names.json").read_text(encoding="utf-8"))["cases"]
        hit = set()
        for case in cases:
            names = f'{case.get("title", "")} {case.get("description", "")}'.lower()
            held = {k for k in keywords["substrings"] if k in names}
            held |= {w for w in keywords["words"] if re.search(f"(?<![a-z0-9]){w}(?![a-z0-9])", names)}
            hit |= held
            with self.subTest(names):
                self.assertEqual(bool(held), case["secure"])
        self.assertEqual(hit, set(keywords["substrings"]) | set(keywords["words"]))

if __name__ == "__main__":
    unittest.main()
