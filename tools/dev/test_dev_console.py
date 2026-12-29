from contextlib import closing, redirect_stdout
import io
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dev_console as dc
import inspect_activity
from test_ui_review import free_port, PLAYWRIGHT_STUB, PRELOAD

FIXTURE_LIBRARY = Path(__file__).resolve().parents[2] / 'protocol/character-library/fixtures/library'


class ActivityTest(unittest.TestCase):
    def test_a_turn_in_the_live_wal_includes_its_motion_without_disclosing_text(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory())) / "local #1"
        folder.mkdir()
        path = folder / "activity.sqlite"
        db = self.enterContext(closing(sqlite3.connect(path)))
        db.execute("PRAGMA journal_mode=WAL")
        with db:
            db.execute("CREATE TABLE trace_events(id INTEGER PRIMARY KEY, t_wall, producer, producer_epoch, seq,"
                       " event_id, trace_id, turn_id, kind, status, event, text)")
            db.executemany("INSERT INTO trace_events VALUES(NULL, 'now', 'agentd', 1, ?, ?, ?, ?, ?, 'ok', ?, 'private')", [
                (1, "a", "t", "first", "input.received", '{"attrs":{"text":{"len":7,"head":"private"}}}'),
                (2, "b", "other", None, "motion.state", '{}'),
                (3, "c", "t", None, "motion.state", '{"causation_id":"a","attrs":{"phase":"started","detail":"private"}}')])
        with closing(dc.read_only(path)) as reader, self.assertRaises(sqlite3.OperationalError):
            reader.execute("DELETE FROM trace_events")

        def read(*args):
            with redirect_stdout(io.StringIO()) as output:
                inspect_activity.main(["events", str(folder), "--turn", "first", "--limit", "1", *args])
            self.assertNotIn("private", output.getvalue())
            return json.loads(output.getvalue())
        latest = read("--behavior")
        self.assertEqual(latest["events"][0]["phase"], "started")
        previous = read("--before", str(latest["before"]))
        self.assertEqual([row["event_id"] for row in previous["events"]], [latest["events"][0]["causation_id"]])
        self.assertIsNone(previous["before"])


class DevCatalogTest(unittest.TestCase):
    """The console's imports go to its own copy of the release library, never into the release library."""

    def setUp(self):
        self.tmp = tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / 'release.json').write_text('{"character_catalog": "library/current.json"}', encoding='utf-8')
        for name, value in {'RUN': tmp, 'MAIN': tmp, 'default_profile': lambda root: tmp / 'release.json',
                            'DEV_LIBRARY': tmp / 'dev-library',
                            'CATALOG': str(tmp / 'dev-library/current.json')}.items():
            self.enterContext(mock.patch.object(dc, name, value))

    def test_the_release_library_is_never_written_and_the_copy_keeps_imports(self):
        release = self.tmp / 'library'
        shutil.copytree(FIXTURE_LIBRARY, release)
        before = (release / 'current.json').read_bytes()
        with mock.patch.object(dc, 'PYTHON', sys.executable):
            catalog = Path(dc.dev_catalog())
            self.assertEqual(catalog, dc.DEV_LIBRARY / 'current.json')
            (dc.DEV_LIBRARY / 'mmd-library').mkdir()
            dc.dev_catalog()
            self.assertTrue((dc.DEV_LIBRARY / 'mmd-library').is_dir())
            self.assertEqual(sorted(p.name for p in release.iterdir()), ['current.json', 'packages'])
            self.assertEqual((release / 'current.json').read_bytes(), before)


class MacTest(unittest.TestCase):
    def test_refuses_the_installed_apps_dirs(self):
        home = Path('/Users/u')
        ok = (Path('/repo/.local/cache/dev-console/support'), Path('/repo/.local/cache/dev-console/agentd-state'))
        self.assertIsNone(dc.check_isolated(*ok, [], home, 'darwin'))
        for support in (home / 'Library/Application Support/Agentic Complex', home / 'Library/Application Support/Agentic Complex/x',
                        home / 'Library/Application Support/local.agenticcomplex.companion'):
            with self.assertRaises(dc.Refused):
                dc.check_isolated(support, ok[1], [], home, 'darwin')
        with self.assertRaises(dc.Refused):
            dc.check_isolated(ok[0], home / 'Library/Application Support/AgenticComplex/agentd', [], home, 'darwin')
        with self.assertRaisesRegex(dc.Refused, '--config'):
            dc.check_isolated(*ok, ['--config', '/x/config.json'], home, 'darwin')


class WindowsTest(unittest.TestCase):
    """The Windows seam, with the platform passed in, so it runs on macOS too."""

    def test_refuses_the_installed_apps_dirs(self):
        home = 'C:\\Users\\u'
        env = {'APPDATA': 'C:\\Users\\u\\AppData\\Roaming', 'LOCALAPPDATA': 'C:\\Users\\u\\AppData\\Local'}
        ok = ('C:\\repo\\.local\\cache\\dev-console\\support', 'C:\\repo\\.local\\cache\\dev-console\\agentd-state')
        self.assertIsNone(dc.check_isolated(*ok, [], home, 'win32', env))
        self.assertIsNone(dc.check_isolated('C:\\Users\\u\\AppData\\Roaming\\Agentic Complex Dev', ok[1], [], home, 'win32', env))
        for support in ('c:\\users\\u\\appdata\\roaming\\agentic complex', 'C:\\Users\\u\\AppData\\Roaming\\Agentic Complex\\x',
                        'C:\\Users\\u\\AppData\\Roaming\\local.agenticcomplex.companion',
                        'C:/Users/u/AppData/Local/Agentic Complex/agentd'):
            with self.subTest(support=support), self.assertRaises(dc.Refused):
                dc.check_isolated(support, ok[1], [], home, 'win32', env)
        # Without APPDATA and LOCALAPPDATA, the same directories under the home directory.
        with self.assertRaises(dc.Refused):
            dc.check_isolated(ok[0], 'C:\\Users\\u\\AppData\\Local\\Agentic Complex\\agentd', [], home, 'win32', {})

    def test_a_link_into_the_installed_apps_dir_is_inside_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            installed, other = Path(tmp) / 'Agentic Complex', Path(tmp) / 'dev'
            (installed / 'agentd').mkdir(parents=True); other.mkdir()
            link = Path(tmp) / 'Agentic Complex Dev'
            if os.name == 'nt':
                import _winapi
                _winapi.CreateJunction(str(installed), str(link))
            else:
                link.symlink_to(installed, target_is_directory=True)
            self.assertTrue(dc.inside(link / 'agentd', installed, 'win32'))
            self.assertFalse(dc.inside(other, installed, 'win32'))


class GateTest(unittest.TestCase):
    def setUp(self):
        self.gate_logs = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='host-gate.')))
        logs = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'logs'
        self.enterContext(mock.patch.object(dc, 'GATE_DAEMON_LOGS', logs))

    def test_only_a_gate_log_dir_or_a_daemon_receipt_dir_is_served(self):
        dc.GATE_DAEMON_LOGS.mkdir(parents=True)
        inside = dc.GATE_DAEMON_LOGS / 'x.log'
        inside.write_text('FAIL: a\n', encoding='utf-8')
        self.assertTrue(dc.gate_log_allowed(inside))
        self.assertTrue(dc.gate_log_allowed(self.gate_logs / 'web-visual.log'))
        for refused in ('/etc/passwd', str(dc.GATE_DAEMON_LOGS / '..' / '..' / '..' / '.git/config'),
                        str(self.gate_logs / '..' / 'other' / 'x.log'), str(self.gate_logs / '..' / '..' / '..' / 'etc/passwd')):
            self.assertFalse(dc.gate_log_allowed(refused), refused)

    def test_a_red_run_whose_receipt_is_pruned_still_names_its_suites(self):
        gone = dc.GATE_DAEMON_LOGS / 'abc-rerun'
        red = {'sha': 'abc', 'result': 'FAIL', 'red': ['web-unit'], 'receipt': str(gone / 'receipt.json'), 'logs': {'web-unit': str(gone / 'web-unit.log')}}
        status = self.gate_logs / 'status.json'
        status.write_text(json.dumps({'daily': red, 'mac': red}), encoding='utf-8')
        with mock.patch.object(dc, 'GATE_STATUS', status), mock.patch.object(dc, 'LAND_LOGS', self.gate_logs):
            runs = dc.gate_state()['daemon_runs']
        self.assertEqual([(r['key'], [(s['id'], s['status'], s['log']) for s in r['suites']]) for r in runs],
                         [(key, [('web-unit', 'FAIL', str(gone / 'web-unit.log'))]) for key in ('daily', 'mac')])


class ShellTest(unittest.TestCase):
    def test_a_build_is_not_shown_as_waiting_for_the_gpu(self):
        shell = dc.Component('shell')
        shell.proc = mock.Mock(pid=1, poll=lambda: None)
        with mock.patch.object(dc.fifo_lock, 'holders', return_value=[{'label': 'gate'}]):
            shell.phase = 'preparing'
            self.assertEqual(shell.snapshot()['phase'], 'preparing')
            shell.phase = 'running'
            self.assertEqual(shell.snapshot()['phase'], 'gpuHold')

    def test_a_check_requires_a_handshake_only_for_a_rendered_character(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        log = root / 'support/logs/companion.log'
        log.parent.mkdir(parents=True)
        parts = {name: mock.Mock() for name in dc.COMPONENTS}
        for part in parts.values():
            part.snapshot.return_value = {'phase': 'running'}
        self.enterContext(mock.patch.multiple(dc, COMPONENTS=parts, SUPPORT_DIR=root / 'support', CATALOG=FIXTURE_LIBRARY / 'current.json',
                                             renderer_sources=lambda _: True, web_listening=lambda: True, agentd_ready=lambda: True,
                                             CHECK_SECONDS=dict.fromkeys(dc.CHECK_SECONDS, 0)))
        for events, expected in ((['avatar idle=empty'], 0), (['avatar idle=text'], 0),
                                 (['avatar idle=empty', 'STATUS avatar=starting'], 1),
                                 (['STATUS avatar=starting', 'HOSTLINK hello character= capabilities='], 1),
                                 (['STATUS avatar=starting', 'HOSTLINK hello character=fixture'], 0)):
            log.write_text(''.join(f'pid=1 supervisor: {event}\n' for event in events), encoding='utf-8')
            with self.subTest(events=events), mock.patch('builtins.print'):
                self.assertEqual(dc.run_check(root / 'check', []), expected)

    def test_a_fresh_check_uses_its_own_voice_engines_and_the_default_switches(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(mock.patch.multiple(dc, PYTHON=sys.executable, STATE_DIR=root / 'agentd-state', SUPPORT_DIR=root / 'support'))
        for platform, suffix in (('darwin', ''), ('win32', '.exe')):
            server = root / 'voice-engine/bin' / ('gsv_server' + suffix)
            server.parent.mkdir(parents=True, exist_ok=True)
            server.touch()
            config = dc.shell_config(None, dc.ROOT, dc.ROOT, platform)
            self.assertEqual(Path(config['gsv_server']), server)
            self.assertEqual({'proactive_speech', 'system_notifications', 'sense_input_counts', 'plugins'} & config.keys(), set())


class ReviewTest(unittest.TestCase):
    def test_the_markup_page_runs_at_the_address_the_console_shows_and_ends_with_the_console(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        (tmp / 'playwright_stub.cjs').write_text(PLAYWRIGHT_STUB, encoding='utf-8')
        (tmp / 'preload.cjs').write_text(PRELOAD, encoding='utf-8')
        env = {'NODE_OPTIONS': f'--require "{(tmp / "preload.cjs").as_posix()}"', 'UI_REVIEW_SENT': str(tmp / 'sent')}
        review = dc.COMPONENTS['review']

        def listening():
            with socket.socket() as s:
                return s.connect_ex(('127.0.0.1', dc.REVIEW_PORT)) == 0

        def wait_until(up):
            deadline = time.time() + 20
            while listening() != up and time.time() < deadline:
                time.sleep(0.1)
            return listening()

        with mock.patch.object(dc, 'REVIEW_PORT', free_port()), mock.patch.object(review, 'log', tmp / 'review.log'), \
                mock.patch.object(os, 'environ', {**os.environ, **env}):
            self.addCleanup(review.stop)
            review.start(str(dc.ROOT))
            self.assertTrue(wait_until(True), review.snapshot())
            dc.stop_all()
            self.assertFalse(wait_until(False))


if __name__ == '__main__':
    unittest.main()
