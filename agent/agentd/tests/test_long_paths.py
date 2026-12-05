r"""Character library reads past MAX_PATH: the \\?\ form of infra.platform."""
import ntpath
import os
from pathlib import Path
import sys
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))
from infra.platform import long_path, plain_path, windows_long_path, windows_plain_path

FIXTURE = AGENTD / "tests" / "fixtures" / "characters"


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

    def test_relative_path_is_made_absolute_first(self):
        result = windows_long_path("lib\\current.json")
        self.assertTrue(result.startswith("\\\\?\\") and result.endswith("\\lib\\current.json"), result)
        if sys.platform == "win32":
            self.assertEqual(result, "\\\\?\\" + os.path.join(os.getcwd(), "lib", "current.json"))

    def test_this_platform_takes_the_windows_form_only_on_windows(self):
        path = str(FIXTURE / "current.json")
        if sys.platform == "win32":
            self.assertEqual(long_path(path), windows_long_path(path))
        else:
            self.assertEqual(long_path(path), path)
        self.assertEqual(plain_path(long_path(path)), path)


if __name__ == "__main__":
    unittest.main()
