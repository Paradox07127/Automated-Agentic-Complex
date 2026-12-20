"""Live verification must isolate the target and never report results from an earlier run."""
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import evidence  # noqa: E402
import windows  # noqa: E402

HOST_RUNNER = HERE.parents[2] / 'private/remote/winhost.py'


class UsageTest(unittest.TestCase):
    def test_usage_delta_keeps_the_session_that_ended_mid_request(self):
        # An ended session's /live/state has no session_id but still carries its totals.
        before = {'_session': 'x', 'requests': 20}
        self.assertEqual(evidence.usage_delta(before, {'_session': None, 'requests': 21}), {'requests': 1})


class WindowsSetupTest(unittest.TestCase):
    ROOT, SUPPORT = 'D:\\Build\\t\\src', 'D:\\Build\\shared\\live-e2e-support'

    def test_config_keeps_the_users_settings_and_sets_the_runs(self):
        existing = {'live_provider': 'other', 'plugins': {'screen_live': False, 'voice': True}, 'guide_seen': ['home'],
                    'voice_provider': 'gsv_api'}
        config = windows.config(existing, self.ROOT, self.SUPPORT, 'D:\\py\\python.exe', 48790, 'mini')
        self.assertEqual((config['live_provider'], config['live_scope'], config['voice_provider']), ('mini', 'window', 'gsv_api'))
        self.assertEqual(config['plugins'], {'voice': True, 'screen_live': True, 'screen_reading': True, 'computer_use': True,
                                             'screen_awareness': True})
        self.assertEqual(config['guide_seen'], ['home', 'live_consent'])
        self.assertEqual(config['ui_language'], 'zh-Hans')
        self.assertEqual(config['agentd_state_dir'], self.SUPPORT + '\\agentd')
        self.assertEqual(config['agentd_dir'], self.ROOT + '\\agent\\agentd')
        self.assertEqual(config['character_catalog'], self.ROOT + '\\agent\\agentd\\tests\\fixtures\\characters\\current.json')
        self.assertFalse(config['share_screenshots'])
        again = windows.config(config, self.ROOT, self.SUPPORT, 'D:\\py\\python.exe', 48790, 'mini')
        self.assertEqual(again['guide_seen'], ['home', 'live_consent'])

    def test_allow_list_has_only_the_fixture(self):
        rules = windows.allow_only_fixture({'schema': 1, 'mode': 'deny', 'bundle_ids': ['x'],
                                            'allow': {'bundle_ids': ['chrome.exe'], 'app_names': ['A'], 'domains': ['a.com']}})
        self.assertEqual(rules['allow'], {'bundle_ids': ['livee2efixture.exe'], 'app_names': [], 'domains': []})
        self.assertEqual((rules['mode'], rules['bundle_ids']), ('allow', ['x']))
        self.assertEqual(windows.allow_only_fixture(None)['schema'], 1)

@unittest.skipUnless(HOST_RUNNER.is_file(), 'needs the Windows build-host runner')
class WindowsHostScriptTest(unittest.TestCase):
    HOST = {'ssh': 'h', 'root': 'D:\\Build', 'deny': ['D:\\Build\\denied'],
            'tools': {'python': 'D:\\Build\\tools\\py\\python.exe', 'node': 'D:\\Build\\tools\\node', 'git': 'E:\\Git\\cmd\\git.exe'}}

    @classmethod
    def setUpClass(cls):
        import winrun
        cls.winrun = winrun

    def test_a_failed_fetch_reports_no_earlier_runs_results(self):
        import contextlib
        import io
        import json
        import subprocess
        import tempfile
        from unittest import mock
        with tempfile.TemporaryDirectory() as tmp:
            config, out = Path(tmp, 'host.json'), Path(tmp, 'out')
            config.write_text(json.dumps(self.HOST), encoding='utf-8')
            (out / 'e2e-out').mkdir(parents=True)
            (out / 'e2e-out' / 'report.json').write_text(json.dumps(
                {'totals': {'requests': 4}, 'scenarios': {'open': {'repeats': [{'status': 'ran'}]}}}), encoding='utf-8')
            host = self.winrun.winhost
            printed = io.StringIO()
            with mock.patch.object(host, 'agentd_locks', return_value={'names': [], 'key': 'k'}), \
                    mock.patch.object(host, 'upload', return_value=(0, '', 'D:\\Build\\.winhost\\x.bat')), \
                    mock.patch.object(host, 'remote', return_value=(0, 'exit=0\nleft=0\nleft_tasks=0\n')), \
                    mock.patch.object(host, 'run', return_value=subprocess.CompletedProcess([], 1, '', 'lost')), \
                    contextlib.redirect_stdout(printed):
                code = self.winrun.main(['--host-config', str(config), '--scenario', 'open', '--out', str(out)])
        result = json.loads(printed.getvalue().splitlines()[-1])
        self.assertEqual(code, 1)
        self.assertFalse(result['ok'])
        self.assertNotIn('scenarios', result)
        self.assertIsNone(result['fetched'])


if __name__ == '__main__':
    unittest.main()
