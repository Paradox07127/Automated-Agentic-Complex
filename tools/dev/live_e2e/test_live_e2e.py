"""Live verification must isolate the target."""
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import windows  # noqa: E402


class WindowsSetupTest(unittest.TestCase):
    def test_allow_list_has_only_the_fixture(self):
        rules = windows.allow_only_fixture({'schema': 1, 'mode': 'deny', 'bundle_ids': ['x'],
                                            'allow': {'bundle_ids': ['chrome.exe'], 'app_names': ['A'], 'domains': ['a.com']}})
        self.assertEqual(rules['allow'], {'bundle_ids': ['livee2efixture.exe'], 'app_names': [], 'domains': []})
        self.assertEqual((rules['mode'], rules['bundle_ids']), ('allow', ['x']))


if __name__ == '__main__':
    unittest.main()
