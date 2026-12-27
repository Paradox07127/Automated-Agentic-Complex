"""Live verification must isolate the target."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[2] / 'agent/agentd'))
import windows  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402


class WindowsSetupTest(unittest.TestCase):
    def test_every_other_app_is_hidden_from_her_and_the_fixture_is_not(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'blacklist.json'
            path.write_text(json.dumps(windows.hide_others({'schema': 1, 'bundle_ids': ['x']}, {'chrome.exe', 'livee2efixture.exe'})))
            hidden = Blacklist(path).rules()
        self.assertLessEqual({'x', 'chrome.exe'}, hidden['bundles'])
        self.assertNotIn('livee2efixture.exe', hidden['bundles'])
        self.assertFalse(hidden.get('all'))


if __name__ == '__main__':
    unittest.main()
