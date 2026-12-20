"""The `/feed` `runtime` notice: one {revision} per change of what GET /character/runtime answers, none without one."""
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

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
        self.controller.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [row], 'scanned_at': 0})
        missing = str(self.root / 'no-pi')
        pi = patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(missing, missing))
        pi.start(); self.addCleanup(pi.stop)
        self.server.runtime_notice = RuntimeNotice(self.controller.runtime_snapshot, self.server.feed.publish)
        self.addCleanup(settle, self.server.runtime_notice)

    def notices(self):
        return [item['data']['revision'] for item in self.server.feed.since(0) if item.get('event') == 'runtime']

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
