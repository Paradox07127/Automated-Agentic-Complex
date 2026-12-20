r"""Character library reads past MAX_PATH: the \\?\ form of infra.platform."""
from pathlib import Path
import sys
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))
from infra.platform import windows_long_path, windows_plain_path


class ConversionTests(unittest.TestCase):
    def test_drive_path_gets_the_prefix_and_backslashes(self):
        self.assertEqual(windows_long_path("D:\\lib/packages\\a\\..\\b\\card.json"), "\\\\?\\D:\\lib\\packages\\b\\card.json")
        self.assertEqual(windows_plain_path("\\\\?\\D:\\lib\\card.json"), "D:\\lib\\card.json")

    def test_unc_path_gets_the_unc_prefix(self):
        self.assertEqual(windows_long_path("\\\\server\\share\\lib\\card.json"), "\\\\?\\UNC\\server\\share\\lib\\card.json")
        self.assertEqual(windows_plain_path("\\\\?\\UNC\\server\\share\\lib\\card.json"), "\\\\server\\share\\lib\\card.json")

    def test_prefixed_path_is_left_alone(self):
        for path in ("\\\\?\\D:\\lib\\card.json", "\\\\?\\UNC\\server\\share\\card.json"):
            self.assertEqual(windows_long_path(path), path)
            self.assertEqual(windows_long_path(windows_long_path(path)), path)
        self.assertEqual(windows_plain_path("D:\\lib\\card.json"), "D:\\lib\\card.json")


if __name__ == "__main__":
    unittest.main()
