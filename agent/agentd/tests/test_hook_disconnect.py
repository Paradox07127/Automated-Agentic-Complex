"""The settings-page disconnect edits only its selected, service-owned hooks."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.agentd_server import AgentdServer
import support
from support import enable_plugins, serve_in_thread


class HookDisconnectTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, 'coding_sessions')
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = AgentdServer(('127.0.0.1', 0), 'hook-only', 'ui-secret', events_token='events-only')
        self.worker = serve_in_thread(self.server)
        self.addCleanup(self.close)
        self.root = Path(self.tmp.name)
        self.url = f'http://127.0.0.1:{self.server.server_port}'
        self.user = {'hooks': [{'type': 'command', 'command': 'my-unrelated-hook'}]}
        self.ours = {'hooks': [{'type': 'command', 'timeout': 65, 'command':
            f'python3 /opt/Endfield/codex_hook_forward.py --endpoint /hook/claude --timeout 62 --url {self.url}'}]}
        self.original = {'model': 'keep-me', 'hooks': {'Stop': [self.user], 'PermissionRequest': [self.ours]}}
        self.server.hook_files = {'claude': self.root / 'settings.json'}
        self.server.hook_files['claude'].write_text(json.dumps(self.original), encoding='utf-8')
        # Windows' localtime refuses times this close to the epoch.
        self.server.hook_seen = {'claude': 1_700_000_001}

    def close(self):
        self.server.shutdown(); self.server.server_close(); self.worker.join(2)

    def request(self, body):
        return support.request(self, 'POST', '/integrations/hooks/disconnect', body, 'ui-secret')

    def test_settings_that_did_not_read_once_are_read_again(self):
        with patch("daemon.diagnostics.install_hooks.load", side_effect=PermissionError):
            self.assertIsNone(self.server._diag_hooks()['claude']['installed'])
        self.assertTrue(self.server._diag_hooks()['claude']['installed'])

    def test_claude_loses_the_approval_hook_and_keeps_the_rest_without_a_copy(self):
        path = self.server.hook_files['claude']
        self.assertTrue(self.server._diag_hooks()['claude']['installed'])
        self.assertEqual(self.request({'target': 'claude'}), (200, {'target': 'claude', 'installed': False}))
        self.assertEqual(json.loads(path.read_text(encoding='utf-8')), {'model': 'keep-me', 'hooks': {'Stop': [self.user]}})
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ['settings.json'])
        self.assertFalse(self.server._diag_hooks()['claude']['installed'])
        self.assertEqual(self.server.hook_seen['claude'], 1_700_000_001)  # historical events remain historical
        self.assertEqual(self.request({'target': 'claude'})[1], {'target': 'claude', 'installed': False})
