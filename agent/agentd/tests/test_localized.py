import re
import unittest
from pathlib import Path

import support  # noqa: F401
from brain.language import localized

ROOT = Path(__file__).resolve().parents[1]
FALLBACK = re.compile(r"\.get\(.+\[['\"]zh-Hans['\"]\]\)")


class LocalizedTest(unittest.TestCase):
    def test_a_missing_language_reads_zh_hans(self):
        self.assertEqual(localized({"zh-Hans": "好", "en": "ok"}, "ja"), "好")
        self.assertEqual(localized({"zh-Hans": "好", "en": "ok"}, "en"), "ok")

    def test_only_localized_spells_the_zh_hans_fallback(self):
        bad = [f"{p.relative_to(ROOT)}:{n}" for p in sorted(ROOT.rglob("*.py")) if "tests" not in p.relative_to(ROOT).parts
               and p.relative_to(ROOT).as_posix() != "brain/language.py"
               for n, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1) if FALLBACK.search(line)]
        self.assertEqual(bad, [], "use brain.language.localized(table, code)")


if __name__ == "__main__":
    unittest.main()
