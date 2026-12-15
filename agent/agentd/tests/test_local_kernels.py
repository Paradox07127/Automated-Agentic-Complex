"""GET /character/local-kernels: the kernels the user already signed in to on this machine, probed with harness_bridge off."""
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler
from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from daemon.agentd_server import AgentdServer
from infra import plugins


def found(backend, path, authenticated=True, supported=True):
    return {'backend': backend, 'runtime_source': 'local_cli', 'path': path, 'version': '1.2.3',
            'entry_supported': supported, 'boundary_verified': True, 'authenticated': authenticated}


DSH = {'id': 'deepseek-harness', 'name': 'DeepSeek Harness', 'command': ['/bin/dsh', '--profile', 'acp'], 'source': 'local'}


class LocalKernelsTests(unittest.TestCase):
    def setUp(self):
        off = patch.dict(plugins.resolved, light_ai=True, harness_bridge=False)
        off.start(); self.addCleanup(off.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48800), 'hook-token', 'ui-token')
        self.server.server_port = 48800
        self.server.egress = EgressPolicy()
        self.server.mouth = object()
        self.controller = self.server.character_agent = CharacterAgentController(self.server, Path(self.tmp.name))
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.server.server_close)
        self.rows = []
        self.scans = []
        test = self

        class Discovery:
            def __init__(self, path):
                test.scans.append(path)

            def scan(self, refresh=False, *, wait=True):
                return {'runtimes': test.rows, 'scanned_at': 0}

        for target, value in (('character_agent.integration.DiscoveryService', Discovery),
                              ('character_agent.harness.acp_agents.find_local', lambda: self.local),
                              ('character_agent.harness.acp_agents.deepseek_signed_in', lambda command: self.dsh_signed_in)):
            p = patch(target, value)
            p.start(); self.addCleanup(p.stop)
        self.local, self.dsh_signed_in = [], False

    def get(self):
        raw = (b'GET /character/local-kernels HTTP/1.1\r\nHost: 127.0.0.1:48800\r\n'
               b'Authorization: Bearer ui-token\r\nContent-Length: 0\r\n\r\n')
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b'\r\n\r\n', 1)
        return int(headers.split()[1]), json.loads(response)

    def states(self):
        status, body = self.get()
        self.assertEqual(status, 200)
        return [(row['name'], row['state']) for row in body['kernels']]

    def test_lists_signed_in_codex_claude_and_deepseek_harness_with_the_bridge_off(self):
        self.assertIsNone(self.controller.discovery)
        self.rows = [found('codex', '/a/codex'), found('codex', '/b/codex'), found('claude', '/a/claude'),
                     found('claude', '/b/claude', authenticated=False)]
        self.local, self.dsh_signed_in = [DSH], True
        self.assertEqual(self.get(), (200, {'kernels': [
            {'backend': 'codex', 'acp_agent': None, 'name': 'Codex', 'version': '1.2.3', 'state': 'ready'},
            {'backend': 'claude', 'acp_agent': None, 'name': 'Claude Code', 'version': '1.2.3', 'state': 'ready'},
            {'backend': 'acp', 'acp_agent': 'deepseek-harness', 'name': 'DeepSeek Harness', 'version': None,
             'state': 'ready'}]}))
        self.assertEqual(len(self.scans), 1)

    def test_says_why_a_kernel_cannot_be_used(self):
        self.rows = [found('codex', '/a/codex', authenticated=False), found('claude', '/a/claude', supported=False)]
        self.local, self.dsh_signed_in = [DSH], False
        self.assertEqual(self.states(), [('Codex', 'signed_out'), ('Claude Code', 'unsupported'), ('DeepSeek Harness', 'signed_out')])
        self.rows, self.local = [], []
        self.assertEqual(self.states(), [('Codex', 'missing'), ('Claude Code', 'missing'), ('DeepSeek Harness', 'missing')])

    def test_a_signed_in_install_stands_for_a_kernel_found_twice(self):
        self.rows = [found('codex', '/a/codex', supported=False), found('codex', '/b/codex', authenticated=False), found('codex', '/c/codex')]
        self.assertEqual(self.states()[0], ('Codex', 'ready'))


if __name__ == '__main__':
    unittest.main()
