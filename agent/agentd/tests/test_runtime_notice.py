"""The `/feed` `runtime` notice: one {revision} per change of what GET /character/runtime answers, none without one."""
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler
from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from character_agent.services.runtime_notice import RuntimeNotice
from daemon.agentd_server import AgentdServer

from support import enable_plugins

PORT = 48811


def settle(notice):
    """Waits until the notice's worker has checked every poke."""
    while (worker := notice.worker) is not None:
        worker.join()


class RuntimeNoticeTests(unittest.TestCase):
    def setUp(self):
        self.snapshot = {'ready': False, 'error': 'runtime_discovery_pending'}
        self.published = []
        self.notice = RuntimeNotice(lambda: dict(self.snapshot), lambda event, data: self.published.append((event, data)))

    def test_a_changed_snapshot_publishes_one_notice_with_a_higher_revision(self):
        self.notice.check()
        self.snapshot.update(ready=True, error=None)
        self.notice.check()
        self.assertEqual(self.published, [('runtime', {'revision': 1}), ('runtime', {'revision': 2})])

    def test_an_unchanged_snapshot_publishes_none(self):
        self.notice.check()
        self.notice.check()
        self.snapshot = {'error': 'runtime_discovery_pending', 'ready': False}  # the same content, built again
        self.notice.check()
        self.assertEqual(self.published, [('runtime', {'revision': 1})])

    def test_a_poke_checks_off_the_calling_thread(self):
        self.notice.poke()
        settle(self.notice)
        self.snapshot['ready'] = True
        self.notice.poke()
        self.notice.poke()
        settle(self.notice)
        self.assertEqual(self.published, [('runtime', {'revision': 1}), ('runtime', {'revision': 2})])

    def test_a_failed_check_leaves_later_pokes_working(self):
        snapshots = iter([OSError('synthetic'), {'ready': True}])

        def snapshot():
            value = next(snapshots)
            if isinstance(value, Exception):
                raise value
            return value
        notice = RuntimeNotice(snapshot, lambda event, data: self.published.append((event, data)))
        with self.assertLogs('character_agent.services.runtime_notice', 'ERROR'):
            notice.poke()
            settle(notice)
        notice.poke()
        settle(notice)
        self.assertEqual(self.published, [('runtime', {'revision': 1})])


class RuntimeNoticeServerTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', PORT), 'hook-token', 'ui-token')
        self.server.server_port = PORT
        self.server.egress = EgressPolicy()
        self.server.mouth = object()
        self.controller = self.server.character_agent = CharacterAgentController(self.server, self.root)
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.server.server_close)
        row = {'backend': 'codex', 'runtime_source': 'local_cli', 'path': '/synthetic/local_cli/codex', 'version': 'test',
               'entry_supported': True, 'boundary_verified': True, 'authenticated': True}
        self.controller.discovery = SimpleNamespace(scan=lambda refresh=False: {'runtimes': [row], 'scanned_at': 0})
        missing = str(self.root / 'no-pi')
        pi = patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(missing, missing))
        pi.start(); self.addCleanup(pi.stop)
        self.server.runtime_notice = RuntimeNotice(self.controller.runtime_snapshot, self.server.feed.publish)
        self.addCleanup(settle, self.server.runtime_notice)

    def request(self, method, body=None):
        payload = b'' if body is None else json.dumps(body).encode()
        raw = (f'{method} /character/runtime HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\n'
               f'Authorization: Bearer ui-token\r\nContent-Type: application/json\r\n'
               f'Content-Length: {len(payload)}\r\n\r\n').encode() + payload
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b'\r\n\r\n', 1)
        settle(self.server.runtime_notice)
        return int(headers.split()[1]), json.loads(response)

    def notices(self):
        return [item['data']['revision'] for item in self.server.feed.since(0) if item.get('event') == 'runtime']

    def test_the_notice_digests_what_the_route_answers(self):
        code, reply = self.request('GET')
        self.assertEqual(code, 200)
        self.assertEqual(reply, json.loads(json.dumps(self.controller.runtime_snapshot())))

    def test_a_write_that_changes_the_snapshot_publishes_and_one_that_does_not_publishes_none(self):
        self.server.runtime_notice.check()
        self.assertEqual(self.notices(), [1])
        self.request('GET')
        self.assertEqual(self.notices(), [1])
        code, reply = self.request('PUT', {'model': 'base-model'})
        self.assertEqual(code, 200, reply)
        self.assertEqual(self.notices(), [1, 2])
        code, reply = self.request('PUT', {'model': 'base-model'})
        self.assertEqual(code, 200, reply)
        self.assertEqual(self.notices(), [1, 2])

    def test_a_sign_in_that_ends_off_any_request_publishes(self):
        release = threading.Event()
        self.controller.logins._codex = lambda cli: release.wait(5)
        self.controller.logins.start('codex', '/synthetic/local_cli/codex')
        self.server.runtime_notice.check()
        self.assertEqual(self.notices(), [1])
        signing_in = next(t for t in threading.enumerate() if t.name == 'kernel-login')
        release.set()
        signing_in.join()
        settle(self.server.runtime_notice)
        self.assertIsNone(self.controller.runtime_snapshot()['product_login']['pending'])
        self.assertEqual(self.notices(), [1, 2])


if __name__ == '__main__':
    unittest.main()
