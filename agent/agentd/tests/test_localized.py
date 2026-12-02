import unittest

import support  # noqa: F401
from brain.language import localized


class LocalizedTest(unittest.TestCase):
    def test_a_missing_language_reads_zh_hans(self):
        self.assertEqual(localized({"zh-Hans": "好", "en": "ok"}, "ja"), "好")
        self.assertEqual(localized({"zh-Hans": "好", "en": "ok"}, "en"), "ok")


if __name__ == "__main__":
    unittest.main()
