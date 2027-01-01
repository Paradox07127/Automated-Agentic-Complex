from contextlib import closing, redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import socket
import sqlite3
import sys
import tempfile
import threading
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
        with mock.patch.object(dc.fifo_lock, 'holders') as holders, mock.patch.dict(os.environ):
            os.environ.pop('LOCK_HELD_gpu', None)
            # The second is another console's shell.
            for label, pid, running in (('gate', 2, 'gpuHold'), ('devconsole:main', 2, 'gpuHold'), ('devconsole:main', 1, 'running')):
                holders.return_value = [{'label': label, 'pid': pid}]
                for phase, shown in (('preparing', 'preparing'), ('running', running)):
                    shell.phase = phase
                    with self.subTest(label=label, pid=pid, phase=phase):
                        self.assertEqual(shell.snapshot()['phase'], shown)
            # The console runs inside a lock its caller holds: the shell takes no ticket of its own.
            holders.return_value = [{'label': 'gate', 'pid': 2}]
            os.environ['LOCK_HELD_gpu'] = '1'
            self.assertEqual(shell.snapshot()['phase'], 'running')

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


class StartTest(unittest.TestCase):
    def component(self, steps):
        component = dc.Component('web')
        component.log = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'web.log'
        component.steps = lambda _checkout: steps
        return component

    def test_two_starts_at_once_leave_one_process(self):
        component = self.component([([sys.executable, '-c', 'import time; time.sleep(60)'], {}, 'run')])
        spawned, spawn, calls, second = [], component._spawn, [], threading.Event()

        def record(*args, **kw):
            spawned.append(spawn(*args, **kw))
            return spawned[-1]

        def worktrees():
            # Both starts have stopped what ran before; the second goes on once the first has its process.
            calls.append(1)
            if len(calls) == 1:
                second.wait(1)
                return []
            second.set()
            deadline = time.time() + 1
            while not spawned and time.time() < deadline:
                time.sleep(0.01)
            return []

        component._spawn = record
        with mock.patch.object(dc, 'worktrees', worktrees):
            starts = [threading.Thread(target=component.start, args=(str(dc.ROOT),)) for _ in range(2)]
            for start in starts: start.start()
            for start in starts: start.join()
        self.addCleanup(lambda: [proc.kill() for proc in spawned if proc])
        deadline = time.time() + 5
        while component.phase != 'running' and time.time() < deadline:
            time.sleep(0.01)
        component.stop()
        self.assertEqual([proc for proc in spawned if proc and proc.poll() is None], [])

    def test_what_a_failed_step_left_running_ends_with_it(self):
        pid = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'pid'
        wrapper = ('import pathlib, subprocess, sys\n'
                   'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
                   'pathlib.Path(sys.argv[1]).write_text(str(child.pid), encoding="utf-8")\n'
                   'sys.exit(3)')
        component = self.component([([sys.executable, '-c', wrapper, pid], {}, 'wait')])
        component._run(component.generation, dc.ROOT)
        self.assertEqual(component.phase, 'failed(exit 3)')
        left, deadline = int(pid.read_text(encoding='utf-8')), time.time() + 5
        while (alive := dc.fifo_lock.alive(left)) and time.time() < deadline:
            time.sleep(0.05)
        if alive:
            os.kill(left, signal.SIGTERM)
        self.assertFalse(alive)

    def test_a_shell_that_ends_or_an_agentd_that_never_answers_ends_the_console(self):
        for code, stopped, reported in (('pass', False, 'shell ended'), ('pass', True, None),
                                        ('import time; time.sleep(60)', False, 'agentd')):
            shell, server, failed = self.component([([sys.executable, '-c', code], {}, 'run')]), mock.Mock(), []
            shell.name, shell.phase = 'shell', 'preparing'
            self.addCleanup(shell.stop)
            run = threading.Thread(target=shell._run, args=(shell.generation, dc.ROOT), daemon=True)
            run.start()
            if code == 'pass':
                run.join()
            if stopped:
                shell.stop()
            with self.subTest(code=code, stopped=stopped), redirect_stderr(io.StringIO()), \
                    mock.patch.multiple(dc, COMPONENTS={'web': dc.Component('web'), 'shell': shell}, agentd_health=lambda: None,
                                        companion_log=lambda: shell.log, LOCK_DIR=shell.log.parent,
                                        CHECK_SECONDS={**dc.CHECK_SECONDS, 'agentd health': 0.5}):
                watch = threading.Thread(target=dc.watch_startup, args=(server, 0, failed), daemon=True)
                watch.start()
                watch.join(3)
                self.assertEqual(len(failed), 1 if reported else 0)
                if reported:
                    self.assertIn(reported, failed[0])
                    server.shutdown.assert_called_once()
                # Ends the watcher that rightly still waits.
                with mock.patch.multiple(dc, shell_running=lambda: True, agentd_ready=lambda: True):
                    watch.join(3)

    def test_a_start_stopped_while_it_prepares_writes_no_config(self):
        wrote = mock.Mock()
        component = self.component([(lambda: component.stop(), {}, 'call'), (wrote, {}, 'call')])
        component._run(component.generation, dc.ROOT)
        wrote.assert_not_called()

    def test_the_shell_waits_for_vite_as_long_as_its_packages_install(self):
        web = mock.Mock()
        web.snapshot.side_effect = lambda: {'phase': 'preparing' if clock[0] < 600 else 'running'}
        clock = [0]
        fake = mock.Mock(time=lambda: clock[0], sleep=lambda _: clock.__setitem__(0, clock[0] + 30))
        with mock.patch.multiple(dc, time=fake, COMPONENTS={'web': web}, web_listening=lambda: clock[0] > 620):
            dc.wait_for_web()
        with mock.patch.multiple(dc, time=fake, COMPONENTS={'web': web}, web_listening=lambda: False), self.assertRaises(OSError):
            dc.wait_for_web()

    def test_an_answer_cut_off_is_no_health(self):
        with socket.create_server(('127.0.0.1', 0)) as agentd:
            def answer():
                connection, _ = agentd.accept()
                with connection:
                    connection.recv(4096)
                    connection.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n{}')
            threading.Thread(target=answer, daemon=True).start()
            with mock.patch.object(dc, 'AGENTD_PORT', agentd.getsockname()[1]):
                self.assertIsNone(dc.agentd_health())

    def test_a_second_console_leaves_the_first_ones_library_alone(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / 'voice-base').mkdir()
        with socket.create_server(('127.0.0.1', 0)) as first, mock.patch.object(dc, 'dev_catalog') as dev_catalog, \
                mock.patch.multiple(dc, PORT=first.getsockname()[1], RUN=tmp, STATE_DIR=tmp / 'agentd-state', SUPPORT_DIR=tmp / 'support',
                                    PYTHON=None, CATALOG=None):
            with self.assertRaises(OSError):
                dc.main([])
        dev_catalog.assert_not_called()


class VoiceEngineTest(unittest.TestCase):
    def test_staging_replaces_its_own_folders_and_keeps_what_else_is_there(self):
        out = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ('bin', 'text-frontend', 'breeze', 'photos'):
            (out / name).mkdir()
        script = Path(dc.__file__).with_name('voice_engine.py')
        builds = ('gsv_server_macos', 'gsv_server_windows', 'breeze_server_macos', 'breeze_server_windows')
        sys.path.insert(0, str(dc.ROOT / 'tools/release'))
        import build_components
        with mock.patch.multiple(build_components, **{name: mock.Mock(side_effect=ValueError('no build')) for name in builds}), \
                mock.patch.object(sys, 'argv', [str(script), str(out)]), redirect_stdout(io.StringIO()):
            runpy.run_path(str(script), run_name='__main__')
        self.assertEqual([path.name for path in out.iterdir()], ['photos'])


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
