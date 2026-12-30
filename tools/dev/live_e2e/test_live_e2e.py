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
import evidence  # noqa: E402
import run  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402


class WindowsSetupTest(unittest.TestCase):
    def test_every_other_app_is_hidden_from_her_and_the_fixture_is_not(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            h = run.WindowsHarness(root / 'out', root / 'work', root / 'support', False)
            h.state.mkdir(parents=True)
            h.blacklist_path.write_text(json.dumps({'mode': 'allow', 'allow': {'bundle_ids': ['livee2efixture.exe']}}), encoding='utf-8')
            h.config_path.write_text(json.dumps({'share_screenshots': True}), encoding='utf-8')
            with mock.patch.object(os, 'environ', dict(os.environ, AGENTD_PYTHON=sys.executable)), \
                    mock.patch.object(run.windows, 'installed_apps', return_value={'chrome.exe', 'livee2efixture.exe'}):
                h.prepare_settings()
            rules = Blacklist(h.blacklist_path)
            self.assertTrue(rules.hides({'bundle_id': 'chrome.exe'}))
            self.assertFalse(rules.hides({'bundle_id': 'livee2efixture.exe'}))
            self.assertFalse(json.loads(h.config_path.read_bytes())['share_screenshots'])


class WaitsTest(unittest.TestCase):
    def test_only_a_reply_that_says_nothing_but_done_after_her_steps_counts_as_one(self):
        def request(*steps):
            return {'steps': [{'stage': stage, 'status': 'ok', 'ms': ms, **more} for stage, ms, more in steps]}

        def reply(ms, steps, took):
            return 'round', ms, {'reason': 'completed', 'steps': steps, 'reply_ms': took}
        worked = request(
            ('command', 900, {'op': 'say'}), reply(950, 0, 950),  # she tells what she is about to do
            ('command', 2000, {'op': 'click'}), ('receipt', 2100, {'op': 'click', 'sent': True}),
            ('settle', 2700, {'settle_ms': 600, 'fresh_ms': 100, 'still_ms': 500, 'pictures': 5}), reply(2700, 1, 1050),
            ('command', 3900, {'op': 'click'}), ('receipt', 4000, {'op': 'click', 'sent': True}),
            ('settle', 4300, {'settle_ms': 300, 'fresh_ms': 150, 'still_ms': 150, 'pictures': 0}), reply(4300, 1, 1200),
            ('command', 5500, {'op': 'done'}), reply(5500, 0, 1200), ('end', 5500, {'reason': 'done'}))
        answered = request(('command', 800, {'op': 'done'}), reply(800, 0, 800), ('end', 800, {'reason': 'answer'}))
        self.assertEqual(evidence.waits([worked, answered]), {
            'fresh_ms': [100, 150], 'still_ms': [500, 150], 'pictures': [5, 0], 'settle_ms': [600, 300],
            'result_to_step': [1800], 'done_alone': [1200], 'result_to_end': [1500]})

    def test_a_wait_the_user_or_a_lost_connection_was_part_of_is_not_hers(self):
        for between in ('aside', 'reconnected'):
            steps = [('command', 1000, {'op': 'click'}), ('receipt', 1100, {'op': 'click', 'sent': True}), (between, 1200, {}),
                     ('settle', 1200, {'status': 'cancelled', 'settle_ms': 100, 'fresh_ms': 100, 'still_ms': 0, 'pictures': 0}),
                     ('round', 1200, {'reason': 'completed', 'steps': 1, 'reply_ms': 1000}),
                     ('command', 9000, {'op': 'click'}), ('receipt', 9100, {'op': 'click', 'sent': True})]
            request = {'steps': [{'stage': stage, 'status': 'ok', 'ms': ms, **more} for stage, ms, more in steps]}
            with self.subTest(between):
                self.assertEqual([*evidence.waits([request]).values()], [[]] * len(evidence.WAITS))


if __name__ == '__main__':
    unittest.main()
