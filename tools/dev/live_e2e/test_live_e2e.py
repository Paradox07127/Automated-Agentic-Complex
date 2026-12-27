"""Live verification must isolate the target."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[2] / 'agent/agentd'))
import run  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402


class WindowsSetupTest(unittest.TestCase):
    def test_every_other_app_is_hidden_from_her_and_the_fixture_is_not(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            h = run.WindowsHarness(root / 'out', root / 'work', root / 'support', False)
            h.state.mkdir(parents=True)
            h.blacklist_path.write_text(json.dumps({'mode': 'allow', 'allow': {'bundle_ids': ['livee2efixture.exe']}}))
            h.config_path.write_text(json.dumps({'share_screenshots': True}))
            with mock.patch.object(os, 'environ', dict(os.environ, AGENTD_PYTHON=sys.executable)), \
                    mock.patch.object(run.windows, 'installed_apps', return_value={'chrome.exe', 'livee2efixture.exe'}):
                h.prepare_settings()
            rules = Blacklist(h.blacklist_path)
            self.assertTrue(rules.hides({'bundle_id': 'chrome.exe'}))
            self.assertFalse(rules.hides({'bundle_id': 'livee2efixture.exe'}))
            self.assertFalse(json.loads(h.config_path.read_bytes())['share_screenshots'])


if __name__ == '__main__':
    unittest.main()
