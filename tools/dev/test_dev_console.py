import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dev_console as dc

FIXTURE_LIBRARY = Path(__file__).resolve().parents[2] / 'protocol/character-library/fixtures/library'


class Paths(unittest.TestCase):
    """The console's support and state dirs under a temporary directory."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        tmp = Path(self.tmp.name)
        patches = {'SUPPORT_DIR': tmp / 'support', 'CONFIG': tmp / 'support/config.json', 'STATE_DIR': tmp / 'agentd-state',
                   'RUN': tmp}
        for name, value in patches.items():
            p = mock.patch.object(dc, name, value)
            p.start()
            self.addCleanup(p.stop)
        for name, value in {'release_catalog': lambda: str(tmp / 'library/current.json'), 'DEV_LIBRARY': tmp / 'dev-library',
                            'CATALOG': str(tmp / 'dev-library/current.json')}.items():
            p = mock.patch.object(dc, name, value)
            p.start()
            self.addCleanup(p.stop)
        # The checkouts under /w have the renderer's sources unless a test says otherwise.
        sources = mock.patch.object(dc, 'renderer_sources', lambda checkout: True)
        sources.start()
        self.addCleanup(sources.stop)

    def tearDown(self):
        self.tmp.cleanup()


class ShellConfigTest(Paths):
    def test_written_owner_only_and_kept_across_runs(self):
        path = dc.write_config(Path('/w/a'), Path('/w/r'))
        self.assertEqual(path, dc.CONFIG)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        saved = json.loads(path.read_text(encoding='utf-8'))
        path.write_text(json.dumps({**saved, 'render_fps': 30}), encoding='utf-8')
        dc.write_config(Path('/w/b'), Path('/w/r'))
        again = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual((again['render_fps'], again['agentd_dir']), (30, '/w/b/agent/agentd'))


class DevCatalogTest(Paths):
    """The console's imports go to its own copy of the release library, never into the release library."""

    def test_copies_the_release_library_unpacked_and_keeps_imports_until_it_changes(self):
        release = Path(self.tmp.name, 'library')
        shutil.copytree(FIXTURE_LIBRARY, release)
        doc = json.loads((release / 'current.json').read_text(encoding='utf-8'))
        doc['unpacked'] = False
        (release / 'current.json').write_text(json.dumps(doc), encoding='utf-8')
        with mock.patch.object(dc, 'PYTHON', sys.executable):
            catalog = Path(dc.dev_catalog())
            self.assertEqual(catalog, dc.DEV_LIBRARY / 'current.json')
            # The release library keeps only package files; the copy keeps the voice files the engine opens by path.
            self.assertNotIn('unpacked', json.loads(catalog.read_text(encoding='utf-8')))
            self.assertTrue((dc.DEV_LIBRARY / 'packages/fixture/1.0.0.acchar').is_file())
            # An import writes into the copy only, and the copy keeps it while the release library is the same.
            (dc.DEV_LIBRARY / 'mmd-library').mkdir()
            dc.dev_catalog()
            self.assertTrue((dc.DEV_LIBRARY / 'mmd-library').is_dir())
            self.assertEqual(sorted(p.name for p in release.iterdir()), ['current.json', 'packages'])
            self.assertIs(json.loads((release / 'current.json').read_text(encoding='utf-8'))['unpacked'], False)
            # A new release library replaces the copy, its imports dropped.
            doc['revision'] += 1
            (release / 'current.json').write_text(json.dumps(doc), encoding='utf-8')
            dc.dev_catalog()
            self.assertFalse((dc.DEV_LIBRARY / 'mmd-library').exists())

class RefusalTest(unittest.TestCase):
    def test_refuses_the_installed_apps_dirs(self):
        home = Path('/Users/u')
        ok = (Path('/repo/.local/cache/dev-console/support'), Path('/repo/.local/cache/dev-console/agentd-state'))
        self.assertIsNone(dc.check_isolated(*ok, [], home))
        for support in (home / 'Library/Application Support/Agentic Complex', home / 'Library/Application Support/Agentic Complex/x',
                        home / 'Library/Application Support/local.agenticcomplex.companion'):
            with self.assertRaises(dc.Refused):
                dc.check_isolated(support, ok[1], [], home)
        with self.assertRaises(dc.Refused):
            dc.check_isolated(ok[0], home / 'Library/Application Support/AgenticComplex/agentd', [], home)
        with self.assertRaisesRegex(dc.Refused, '--config'):
            dc.check_isolated(*ok, ['--config', '/x/config.json'], home)

class RecordsTest(Paths):
    """agentd's trace events, read from its database without writing."""

    def trace_db(self):
        dc.STATE_DIR.mkdir(parents=True)
        db = dc.sqlite3.connect(dc.STATE_DIR / 'agentd.sqlite')
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('CREATE TABLE trace_events (id INTEGER PRIMARY KEY, t_wall TEXT, kind TEXT, status TEXT, trace_id TEXT, '
                   'turn_id TEXT, event TEXT, text TEXT)')
        rows = [('2026-11-21T06:26:29.475-05:00', 'model.started', 'ok', 'bbb57074-71', 't1', {'attrs': {}}, None),
                ('2026-11-21T06:26:29.480-05:00', 'behavior.ticked', 'ok', 'ccc', None, {'attrs': {}}, None),
                ('2026-11-21T06:26:29.497-05:00', 'model.finished', 'ok', 'bbb57074-71', 't1',
                 {'attrs': {'model': 'fixture', 'input_tokens': 20}, 'duration_ms': 21}, None),
                ('2026-11-21T06:26:29.500-05:00', 'speech.finished', 'failed', 'bbb57074-71', 't1',
                 {'attrs': {'reason': 'unreachable'}}, {'text': '第一行\n第二行'})]
        db.executemany('INSERT INTO trace_events (t_wall, kind, status, trace_id, turn_id, event, text) VALUES (?,?,?,?,?,?,?)',
                       [(*r[:5], json.dumps(r[5]), r[6] and json.dumps(r[6], ensure_ascii=False)) for r in rows])
        db.commit()
        return db

    def test_the_trace_is_read_without_writing(self):
        db = self.trace_db()
        self.addCleanup(db.close)
        self.assertEqual(dc.trace_lines(), [
            '2026-11-21T06:26:29.475-05:00 model.started trace=bbb57074 turn=t1',
            '2026-11-21T06:26:29.497-05:00 model.finished trace=bbb57074 turn=t1 model=fixture input_tokens=20 duration_ms=21',
            '2026-11-21T06:26:29.500-05:00 speech.finished failed trace=bbb57074 turn=t1 reason=unreachable text=第一行 第二行'])
        with closing_read_only(dc.STATE_DIR / 'agentd.sqlite') as reader, self.assertRaises(dc.sqlite3.OperationalError):
            reader.execute("DELETE FROM trace_events")


def closing_read_only(path):
    return dc.closing(dc.read_only(path))

class CleanupTest(unittest.TestCase):
    def test_child_exiting_during_sigterm_still_cleans_up_and_stops_web(self):
        shell, web = dc.Component('shell'), mock.Mock()
        shell.phase, shell.proc = 'running', mock.Mock(pid=42)
        shell.proc.poll.return_value = None
        with mock.patch.dict(dc.COMPONENTS, shell=shell, web=web), \
                mock.patch.object(os, 'kill', side_effect=ProcessLookupError), mock.patch.object(os, 'killpg') as killpg:
            dc.stop_all()
        killpg.assert_any_call(42, signal.SIGKILL)
        web.stop.assert_called_once()

    @unittest.skipIf(sys.platform == 'win32', "Windows ends the shell's whole tree with taskkill, without an ordered quit")
    def test_shell_stop_quits_the_launcher_through_its_yielding_lock_process_and_nothing_restarts(self):
        """The launcher quits its renderer, agentd and helper in order; fifo_lock.py passes it SIGTERM and exits."""
        with tempfile.TemporaryDirectory() as tmp:
            marks = Path(tmp)
            child = (f'import os, signal, sys, time, pathlib\n'
                     f'signal.signal(signal.SIGTERM, lambda *_: (pathlib.Path({str(marks)!r}, "child").write_text("term"), sys.exit(0)))\n'
                     f'with open(pathlib.Path({str(marks)!r}, "starts"), "a") as f: f.write("start\\n")\n'
                     f'pathlib.Path({str(marks)!r}, "ready").write_text(str(os.getpid()))\n'
                     f'time.sleep(30)\n')
            env = {k: v for k, v in os.environ.items() if not k.startswith('LOCK_HELD_')}
            env['AAC_LOCK_DIR'] = str(marks / 'locks')
            component = dc.Component('shell')
            component.phase = 'running'
            component.proc = subprocess.Popen(
                [sys.executable, '-I', str(dc.ROOT / 'tools/platform/fifo_lock.py'), 'run', '--yield', 'gpu', 'devconsole:t',
                 sys.executable, '-c', child], env=env, start_new_session=True)
            deadline = time.time() + 10
            while not (marks / 'ready').exists() and time.time() < deadline:
                time.sleep(0.05)
            component.stop()
            self.assertEqual((marks / 'child').read_text(encoding='utf-8'), 'term')
            self.assertEqual((marks / 'starts').read_text(encoding='utf-8'), 'start\n')
            self.assertEqual([p.name for p in (marks / 'locks/gpu.queue').iterdir()], ['.lock'])


class WindowsTest(Paths):
    """The Windows seam, with the platform passed in, so it runs on macOS too."""

    def test_stop_kills_the_process_tree(self):
        for phase in ('preparing', 'running'):
            with self.subTest(phase=phase):
                component, proc = dc.Component('shell'), mock.Mock(pid=42)
                component.phase, component.proc = phase, proc
                proc.poll.return_value = None
                with mock.patch.object(dc.subprocess, 'run') as run, mock.patch.object(os, 'kill') as kill, \
                        mock.patch.object(os, 'killpg') as killpg:
                    component.stop('win32')
                self.assertEqual(run.call_args.args[0], ['taskkill', '/T', '/F', '/PID', '42'])
                proc.wait.assert_called()
                kill.assert_not_called()
                killpg.assert_not_called()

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
        # A symlink stands in for a Windows junction here; os.path.realpath resolves both.
        with tempfile.TemporaryDirectory() as tmp:
            installed, other = Path(tmp) / 'Agentic Complex', Path(tmp) / 'dev'
            (installed / 'agentd').mkdir(parents=True); other.mkdir()
            link = Path(tmp) / 'Agentic Complex Dev'; link.symlink_to(installed, target_is_directory=True)
            self.assertTrue(dc.inside(link / 'agentd', installed, 'win32'))
            self.assertFalse(dc.inside(other, installed, 'win32'))


class CheckTest(Paths):
    """--check: starts web and the shell, waits for each step in turn, prints one line and stops everything."""

    def run_check(self, reached, phase='running', catalog=True):
        library, self.check = Path(self.tmp.name, 'library/current.json'), Path(self.tmp.name, 'check')
        self.check.mkdir()
        if catalog:
            library.parent.mkdir(parents=True)
            library.write_text('{"schema": "endfield-character-library/v2", "revision": 0, "characters": []}', encoding='utf-8')
        fakes = {name: mock.Mock(snapshot=mock.Mock(return_value={'phase': phase})) for name in ('web', 'shell')}
        probes = {name: (lambda name=name: name in reached) for name in ('web_listening', 'shell_running', 'agentd_ready', 'renderer_hello')}
        out = []
        with mock.patch.dict(dc.COMPONENTS, fakes), mock.patch.object(dc, 'CHECK_SECONDS', dict.fromkeys(dc.CHECK_SECONDS, 0.2)), \
                mock.patch.multiple(dc, **probes), mock.patch.object(dc, 'stop_all') as stop_all, \
                mock.patch.object(dc.tempfile, 'mkdtemp', return_value=str(self.check)), \
                mock.patch.object(dc, 'CATALOG', None), \
                mock.patch.object(dc.time, 'sleep'), mock.patch('builtins.print', lambda *a, **kw: out.append(' '.join(map(str, a)))):
            with self.assertRaises(SystemExit) as exit:
                dc.main(['--check', '--quit-after', '5'])
            self.catalog = dc.CATALOG
        return exit.exception.code, out, fakes, stop_all

    def test_fails_when_a_component_stops(self):
        code, out, _, _ = self.run_check({'web_listening'}, phase='failed(exit 1)')
        self.assertEqual(code, 1)
        self.assertIn('fail at builds (web failed(exit 1), shell failed(exit 1))', out[-1])

    def test_leaves_the_consoles_library_alone(self):
        shared = dc.DEV_LIBRARY
        (shared / 'mmd-library').mkdir(parents=True)
        self.run_check({'web_listening'}, phase='failed(exit 1)')
        self.assertTrue((shared / 'mmd-library').is_dir())
        self.assertTrue(Path(self.catalog).is_relative_to(self.check))


class GateTest(unittest.TestCase):
    def setUp(self):
        self.gate_logs = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='host-gate.')))
        logs = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'logs'
        self.enterContext(mock.patch.object(dc, 'GATE_DAEMON_LOGS', logs))

    def test_gate_page_keeps_the_running_batch_while_waiting_for_a_verdict(self):
        status = self.gate_logs / 'status.json'
        status.write_text(json.dumps({'last': None, 'last_red': None}), encoding='utf-8')
        running = self.gate_logs / 'land-batch.log'
        running.write_text('== run 1: abc on main def\n', encoding='utf-8')
        os.utime(running, (1, 1))
        (self.gate_logs / 'land-pending.log').write_text('GATE PASS\n', encoding='utf-8')
        with mock.patch.multiple(dc, LAND_LOGS=self.gate_logs, GATE_STATUS=status, GATE_LOCKS=(),
                                 commits_since=lambda *_: []):
            state = dc.gate_state()
        self.assertEqual(state['land']['log'], str(running))
        self.assertEqual(state['daemon_runs'], [])

    def test_only_a_gate_log_dir_or_a_daemon_receipt_dir_is_served(self):
        dc.GATE_DAEMON_LOGS.mkdir(parents=True)
        inside = dc.GATE_DAEMON_LOGS / 'x.log'
        inside.write_text('FAIL: a\n', encoding='utf-8')
        self.assertTrue(dc.gate_log_allowed(inside))
        self.assertTrue(dc.gate_log_allowed(self.gate_logs / 'web-visual.log'))
        for refused in ('/etc/passwd', str(dc.GATE_DAEMON_LOGS / '..' / '..' / '..' / '.git/config'),
                        str(self.gate_logs / '..' / 'other' / 'x.log'), str(self.gate_logs / '..' / '..' / '..' / 'etc/passwd')):
            self.assertFalse(dc.gate_log_allowed(refused), refused)

if __name__ == '__main__':
    unittest.main()
