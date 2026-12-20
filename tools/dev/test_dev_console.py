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
    def test_a_checkout_without_the_renderer_names_no_renderer(self):
        with mock.patch.object(dc, 'renderer_sources', lambda checkout: False):
            config = dc.shell_config(None, Path('/w/a'), Path('/w/r'))
        self.assertNotIn('avatar_app', config)
        self.assertNotIn('avatar_executable', config)

    def test_names_the_voice_engine_only_once_it_is_staged(self):
        with mock.patch.object(dc, 'VOICE_ENGINE', Path(self.tmp.name, 'voice-engine')):
            old = {'gsv_server': '/gone/gsv_server', 'gsv_sidecar_script': '/gone/text_sidecar.py'}
            self.assertFalse({'gsv_server', 'gsv_sidecar_script'} & set(dc.shell_config(old, Path('/w/a'), Path('/w/r'))))
            server = dc.VOICE_ENGINE / 'bin/gsv_server'
            server.parent.mkdir(parents=True)
            server.touch()
            config = dc.shell_config(None, Path('/w/a'), Path('/w/r'))
        self.assertEqual(config['gsv_server'], str(server))
        self.assertEqual(config['gsv_sidecar_script'], str(server.parents[1] / 'text-frontend/tools/text_sidecar.py'))

    def test_names_breeze_server_only_once_it_is_staged(self):
        with mock.patch.object(dc, 'VOICE_ENGINE', Path(self.tmp.name, 'voice-engine')):
            self.assertNotIn('breeze_server', dc.shell_config({'breeze_server': '/gone/breeze-server'}, Path('/w/a'), Path('/w/r')))
            for platform, name in (('darwin', 'breeze-server'), ('win32', 'breeze-server.exe')):
                with self.subTest(platform=platform), mock.patch.object(dc, 'agentd_python', lambda platform: '/p'):
                    server = dc.VOICE_ENGINE / 'breeze' / name
                    server.parent.mkdir(parents=True, exist_ok=True)
                    server.touch()
                    config = dc.shell_config(None, Path('/w/a'), Path('/w/r'), platform)
                    self.assertEqual(config['breeze_server'], str(server))
                    # gsv.cpp's engine did not stage: breeze-server stands on its own.
                    self.assertNotIn('gsv_server', config)

    def test_names_the_chosen_checkouts_and_the_console_dirs(self):
        agentd, renderer = Path('/w/a'), Path('/w/r')
        config = dc.shell_config(None, agentd, renderer)
        self.assertEqual(config['agentd_dir'], '/w/a/agent/agentd')
        self.assertEqual(config['avatar_executable'], '/w/r/private/renderer/host/.build/debug/metal-avatar-host')
        self.assertEqual(config['avatar_app'], '/w/r/private/renderer/host/.build/debug')
        self.assertEqual(config['python'], str(dc.MAIN / 'agent/.venv/bin/python'))
        self.assertEqual(config['agentd_port'], 48790)
        self.assertEqual(config['support_dir'], str(dc.SUPPORT_DIR))
        self.assertEqual(config['agentd_state_dir'], str(dc.STATE_DIR))
        self.assertEqual(config['character_catalog'], dc.CATALOG)
        self.assertEqual(config['plugins'], {'screen_awareness': False, 'computer_use': False})
        self.assertNotIn('observe_activity', config)
        self.assertNotIn('computer_use_enabled', config)

    def test_keeps_settings_and_recomputes_the_managed_keys(self):
        old = {'render_fps': 45, 'plugins': {'screen_awareness': True}, 'agentd_dir': '/old', 'agentd_port': 1, 'support_dir': '/old'}
        config = dc.shell_config(old, Path('/w/a'), Path('/w/r'))
        self.assertEqual((config['render_fps'], config['plugins']), (45, {'screen_awareness': True}))
        self.assertEqual((config['agentd_dir'], config['agentd_port'], config['support_dir']),
                         ('/w/a/agent/agentd', 48790, str(dc.SUPPORT_DIR)))

    def test_services_are_off_unless_the_config_chose_them(self):
        config = dc.shell_config({'render_fps': 45}, Path('/w/a'), Path('/w/r'))
        self.assertNotIn('services', config)
        self.assertFalse({'voice_service', 'tts_url', 'tts_tunnel_host'} & config.keys())
        chosen = {'services': {'tts': {'mode': 'ssh', 'url': 'http://127.0.0.1:9999', 'ssh_host': 'ws'}}}
        self.assertLessEqual(chosen.items(), dc.shell_config(chosen, Path('/w/a'), Path('/w/r')).items())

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

    def test_none_without_a_release_library(self):
        self.assertIsNone(dc.dev_catalog())
        self.assertFalse(dc.DEV_LIBRARY.exists())

    def test_an_empty_library_when_the_profile_names_none(self):
        dc.DEV_LIBRARY.mkdir()
        (dc.DEV_LIBRARY / '.release-sha256').write_text('0' * 64, encoding='utf-8')
        with mock.patch.object(dc, 'release_catalog', lambda: None), mock.patch.object(dc, 'PYTHON', sys.executable):
            catalog = Path(dc.dev_catalog())
            self.assertEqual(json.loads(catalog.read_text(encoding='utf-8'))['characters'], [])
            # The console's imports stay in it.
            (dc.DEV_LIBRARY / 'mmd-library').mkdir()
            self.assertEqual(Path(dc.dev_catalog()), catalog)
        self.assertTrue((dc.DEV_LIBRARY / 'mmd-library').is_dir())


class CommandTest(Paths):
    def test_shell_runs_under_the_yielding_gpu_lock_with_the_dev_pages_and_passes_the_extra_arguments(self):
        command = dc.shell_command(Path('/w/tree'), ['--no-push-to-talk', '--no-attention'])
        self.assertEqual(command[:2], [dc.ROOT / 'tools/platform/gpu-lock.sh', '--yield'])
        self.assertEqual(command[command.index('--dev-web-server') + 1], 'http://127.0.0.1:5190')
        self.assertEqual(command[-2:], ['--no-push-to-talk', '--no-attention'])

    def test_a_live_shell_without_the_gpu_lock_shows_gpu_hold(self):
        shell = dc.Component('shell')
        shell.proc = mock.Mock(pid=42)
        for phase in ('preparing', 'running'):
            for alive, holders, shown in ((True, [{'label': 'gate:x'}], 'gpuHold'), (True, [{'label': 'devconsole:tree'}], phase),
                                          (True, [], phase), (False, [{'label': 'gate:x'}], phase)):
                shell.phase = phase
                shell.proc.poll.return_value = None if alive else 0
                with self.subTest(phase=phase, alive=alive, holders=holders), \
                        mock.patch.object(dc.fifo_lock, 'holders', return_value=holders):
                    self.assertEqual(shell.snapshot()['phase'], shown)

    def test_without_the_renderer_the_shell_runs_node_modules_electron(self):
        shell = Path(self.tmp.name, 'shell')
        (shell / 'app/electron').mkdir(parents=True)
        with mock.patch.object(dc, 'renderer_sources', lambda checkout: False), \
                mock.patch.dict(dc.PARTS, {'agentd': str(shell), 'renderer': str(shell)}):
            steps = dc.COMPONENTS['shell'].steps(shell)
        self.assertEqual(steps[-1], (dc.shell_command(shell, dc.SHELL_ARGS), {'env': {**os.environ,
                         'AGENTD_FRAME_LOG': str(dc.STATE_DIR / 'harness-frames.jsonl')}}, 'run'))

    def test_release_renderer_builds_and_names_the_release_host(self):
        with mock.patch.object(dc, 'RENDERER_BUILD', 'release'):
            config = dc.shell_config(None, Path('/w/a'), Path('/w/r'))
            builds = [c for c, _, mode in dc.COMPONENTS['shell'].steps(Path('/w/s')) if mode == 'wait' and 'metal-avatar-host' in c]
        self.assertEqual(config['avatar_executable'], '/w/r/private/renderer/host/.build/release/metal-avatar-host')
        self.assertEqual(config['avatar_app'], '/w/r/private/renderer/host/.build/release')
        self.assertEqual([c[:4] for c in builds], [['swift', 'build', '-c', 'release']])

    def test_main_takes_release_renderer_and_keeps_it_from_the_shell(self):
        started = []
        with mock.patch.object(dc, 'RENDERER_BUILD', 'debug'), mock.patch.object(dc.http.server, 'ThreadingHTTPServer'), \
                mock.patch.object(dc.signal, 'signal'), mock.patch.object(dc, 'stop_all'), \
                mock.patch.object(dc.Component, 'start', lambda self, checkout, args=None: started.append(args)):
            dc.main(['--release-renderer', '--quit-after', '5'])
            self.assertEqual(dc.RENDERER_BUILD, 'release')
        self.assertEqual(started[1], dc.SHELL_ARGS + ['--quit-after', '5'])

    def test_web_runs_vite_with_the_hmr_port_and_no_fake_bridge(self):
        web = Path(self.tmp.name, 'w')
        (web / 'web/node_modules').mkdir(parents=True)
        [(command, kw, mode)] = dc.COMPONENTS['web'].steps(web)
        self.assertEqual(command, ['npx', 'vite', '--host', '127.0.0.1', '--port', 5190, '--strictPort'])
        self.assertEqual((kw['cwd'], kw['env']['EF_DEV_HMR_PORT'], mode), (web / 'web', '5190', 'run'))
        self.assertNotIn('VITE_EF_DEV_CONSOLE', kw['env'])

    def test_missing_dependencies_use_the_selected_package_lock(self):
        main, checkout = Path(self.tmp.name, 'main'), Path(self.tmp.name, 'checkout')
        for name, relative in [('web', 'web'), ('shell', 'app/electron')]:
            package = checkout / relative
            package.mkdir(parents=True)
            (package / 'package-lock.json').write_text('{"name":"selected"}', encoding='utf-8')
            with self.subTest(component=name), mock.patch.object(dc, 'MAIN', main):
                for has_modules in (False, True):
                    if has_modules:
                        (main / relative / 'node_modules').mkdir(parents=True)
                        (main / relative / 'package-lock.json').write_text('{"name":"main"}', encoding='utf-8')
                    with self.subTest(main_installed=has_modules):
                        command, kw, mode = dc.Component(name).steps(checkout)[0]
                        self.assertEqual((command[:2], kw.get('cwd'), mode), (['npm', 'ci'], package, 'wait'))


class RefusalTest(unittest.TestCase):
    def test_refuses_the_installed_apps_port_and_dirs(self):
        home = Path('/Users/u')
        ok = (Path('/repo/.local/cache/dev-console/support'), Path('/repo/.local/cache/dev-console/agentd-state'))
        self.assertIsNone(dc.check_isolated(*ok, 48790, [], home))
        with self.assertRaisesRegex(dc.Refused, '48800'):
            dc.check_isolated(*ok, 48800, [], home)
        for support in (home / 'Library/Application Support/Agentic Complex', home / 'Library/Application Support/Agentic Complex/x',
                        home / 'Library/Application Support/local.agenticcomplex.companion'):
            with self.assertRaises(dc.Refused):
                dc.check_isolated(support, ok[1], 48790, [], home)
        with self.assertRaises(dc.Refused):
            dc.check_isolated(ok[0], home / 'Library/Application Support/AgenticComplex/agentd', 48790, [], home)
        with self.assertRaisesRegex(dc.Refused, '--config'):
            dc.check_isolated(*ok, 48790, ['--config', '/x/config.json'], home)

    def test_main_exits_before_starting_anything(self):
        with mock.patch.object(dc, 'AGENTD_PORT', 48800), mock.patch.object(dc.http.server, 'ThreadingHTTPServer') as server:
            with self.assertRaises(SystemExit) as e:
                dc.main([])
        self.assertNotEqual(e.exception.code, 0)
        server.assert_not_called()

    def test_write_config_refuses_too(self):
        with mock.patch.object(dc, 'SUPPORT_DIR', Path.home() / 'Library/Application Support/Agentic Complex'):
            with self.assertRaises(dc.Refused):
                dc.write_config(Path('/w/a'), Path('/w/r'))


class StartupTest(Paths):
    """A start that fails before the shell and agentd are up prints one line and exits 1."""

    def fakes(self, phase):
        return {name: mock.Mock(snapshot=mock.Mock(return_value={'phase': phase}), log=Path(self.tmp.name, f'{name}.log'))
                for name in ('web', 'shell')}

    def test_a_failed_step_is_a_failure(self):
        with mock.patch.dict(dc.COMPONENTS, self.fakes("failed([Errno 2] No such file or directory: 'npm')")):
            failure = dc.startup_failure(0)
        self.assertIn("web failed([Errno 2] No such file or directory: 'npm')", failure)

    def test_a_config_error_after_this_start_is_a_failure(self):
        log = dc.SUPPORT_DIR / 'logs/companion.log'
        log.parent.mkdir(parents=True)
        log.write_text('t companion: ERROR config old\n', encoding='utf-8')
        start = log.stat().st_size
        with mock.patch.dict(dc.COMPONENTS, self.fakes('running')):
            self.assertIsNone(dc.startup_failure(start))
            with log.open('a', encoding='utf-8') as f:
                f.write('t companion: STARTED pid=1\nt companion: ERROR config 缺少字段 characters\n')
            failure = dc.startup_failure(start)
        self.assertIn('ERROR config 缺少字段 characters', failure)
        self.assertNotIn('ERROR config old', failure)

    def test_main_prints_the_failure_and_exits_1(self):
        class Server:
            def __init__(self, *_):
                self.done = dc.threading.Event()
            def serve_forever(self):
                self.done.wait(5)
            def shutdown(self):
                self.done.set()
        errors = []
        with mock.patch.object(dc.http.server, 'ThreadingHTTPServer', Server), mock.patch.object(dc.signal, 'signal'), \
                mock.patch.object(dc, 'stop_all') as stop_all, mock.patch.object(dc.Component, 'start'), \
                mock.patch.object(dc, 'startup_failure', lambda start: 'shell failed(exit 1)'), \
                mock.patch.object(dc.sys, 'stderr', mock.Mock(write=errors.append)):
            with self.assertRaises(SystemExit) as e:
                dc.main([])
        self.assertEqual(e.exception.code, 1)
        self.assertIn('dev console: shell failed(exit 1)', ''.join(errors))
        stop_all.assert_called_once()



class StatusTest(Paths):
    """What the console page shows besides each process's phase."""

    def companion(self, text):
        log = dc.SUPPORT_DIR / 'logs/companion.log'
        log.parent.mkdir(parents=True, exist_ok=True)
        with log.open('a', encoding='utf-8') as f:
            f.write(text)
        return log

    def test_renderer_link_is_the_last_hostlink_line_of_this_run(self):
        self.assertEqual(dc.renderer_link(0), {'state': 'waiting', 'character': None})
        log = self.companion('t hostlink: HOSTLINK hello character=old capabilities=a\n')
        mark = log.stat().st_size
        self.assertEqual(dc.renderer_link(mark)['state'], 'waiting')
        self.companion('t hostlink: HOSTLINK avatar connected\n')
        self.assertEqual(dc.renderer_link(mark)['state'], 'connecting')
        self.companion('t hostlink: HOSTLINK hello character=jsspsi capabilities=heartbeat,ack\nt hostlink: HOSTLINK heartbeat\n')
        self.assertEqual(dc.renderer_link(mark), {'state': 'connected', 'character': 'jsspsi'})
        self.companion('t hostlink: HOSTLINK avatar disconnected: EOF\n')
        self.assertEqual(dc.renderer_link(mark)['state'], 'disconnected')

    def test_shell_start_records_the_heads_it_builds_and_the_log_mark(self):
        self.companion('before\n')
        trees = [{'path': '/w/s', 'head': 'aaa'}, {'path': '/w/a', 'head': 'bbb'}, {'path': '/w/r', 'head': 'ccc'}]
        shell = dc.Component('shell')
        with mock.patch.object(dc, 'worktrees', return_value=trees), mock.patch.object(dc.Component, '_run'), \
                mock.patch.dict(dc.PARTS, {'agentd': '/w/a', 'renderer': '/w/r'}):
            shell.start('/w/s')
            web = dc.Component('web')
            web.start('/w/a')
        self.assertEqual(shell.snapshot()['built'], {'shell': 'aaa', 'agentd': 'bbb', 'renderer': 'ccc'})
        self.assertEqual(shell.mark, len('before\n'))
        self.assertEqual(web.snapshot()['built'], {'web': 'bbb'})

    def test_agentd_health_is_its_object_or_none(self):
        class Connection:
            body = b'{"status": "ok", "degraded": ["tts"]}'
            def __init__(self, *_, **__): pass
            def request(self, *_): pass
            def getresponse(self): return mock.Mock(read=lambda: self.body)
            def close(self): pass
        with mock.patch.object(dc.http.client, 'HTTPConnection', Connection):
            self.assertEqual(dc.agentd_health(), {'status': 'ok', 'degraded': ['tts']})
            self.assertTrue(dc.agentd_ready())
            Connection.body = b'[]'
            self.assertIsNone(dc.agentd_health())
            self.assertFalse(dc.agentd_ready())
            Connection.request = mock.Mock(side_effect=ConnectionRefusedError)
            self.assertIsNone(dc.agentd_health())

    def serve(self):
        server = dc.http.server.ThreadingHTTPServer(('127.0.0.1', 0), dc.Handler)
        dc.threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def get(path):
            connection = dc.http.client.HTTPConnection('127.0.0.1', server.server_address[1], timeout=5)
            connection.request('GET', path, headers={'Host': f'127.0.0.1:{dc.PORT}'})
            return connection.getresponse().read()
        return get

    def test_state_has_agentd_health_and_the_renderer_link_while_the_shell_runs(self):
        get = self.serve()
        fakes = {n: mock.Mock(snapshot=mock.Mock(return_value={'phase': 'running', 'built': None}), mark=7)
                 for n in ('web', 'shell')}
        with mock.patch.dict(dc.COMPONENTS, fakes), mock.patch.object(dc, 'worktrees', return_value=[]), \
                mock.patch.object(dc, 'agentd_health', return_value={'status': 'ok', 'degraded': []}), \
                mock.patch.object(dc, 'renderer_link', return_value={'state': 'connected', 'character': 'x'}) as link:
            state = json.loads(get('/api/state'))
            link.assert_called_once_with(7)
            self.assertEqual(state['agentd'], {'status': 'ok', 'degraded': []})
            self.assertEqual(state['renderer'], {'state': 'connected', 'character': 'x'})
            self.assertEqual(state['ports'], {'console': 48780, 'web': 5190, 'agentd': 48790})
            self.assertEqual(set(state['logs']), set(dc.LOGS) | set(dc.RECORDS))
            for fake in fakes.values():
                fake.snapshot.return_value = {'phase': 'stopped'}
            state = json.loads(get('/api/state'))
        self.assertEqual((state['agentd'], state['renderer']), (None, None))

    def test_a_long_log_is_its_tail_from_a_whole_line(self):
        get = self.serve()
        log = Path(self.tmp.name, 'web.log')
        log.write_text('first line\nsecond\nthird\n', encoding='utf-8')
        with mock.patch.dict(dc.LOGS, {'web': log}):
            self.assertEqual(get('/api/log?component=web'), log.read_bytes())
            with mock.patch.object(dc, 'LOG_TAIL', 12):
                self.assertEqual(get('/api/log?component=web'), b'third\n')


class RecordsTest(Paths):
    """agentd's trace events and character runs, read from its databases without writing."""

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

    def test_trace_lines_are_the_events_without_the_behavior_tick(self):
        self.assertEqual(dc.trace_lines(), [])
        self.addCleanup(self.trace_db().close)
        self.assertEqual(dc.trace_lines(), [
            '2026-11-21T06:26:29.475-05:00 model.started trace=bbb57074 turn=t1',
            '2026-11-21T06:26:29.497-05:00 model.finished trace=bbb57074 turn=t1 model=fixture input_tokens=20 duration_ms=21',
            '2026-11-21T06:26:29.500-05:00 speech.finished failed trace=bbb57074 turn=t1 reason=unreachable text=第一行 第二行'])
        with mock.patch.object(dc, 'RECORD_ROWS', 1):
            self.assertEqual(len(dc.trace_lines()), 1)

    def test_the_trace_is_read_without_writing(self):
        db = self.trace_db()
        self.addCleanup(db.close)
        with closing_read_only(dc.STATE_DIR / 'agentd.sqlite') as reader, self.assertRaises(dc.sqlite3.OperationalError):
            reader.execute("DELETE FROM trace_events")

    def test_run_lines_merge_events_and_items_in_time_order(self):
        (dc.STATE_DIR / 'character-agent').mkdir(parents=True)
        db = dc.sqlite3.connect(dc.STATE_DIR / 'character-agent/runs.sqlite')
        self.addCleanup(db.close)
        db.execute('CREATE TABLE character_run_events (run_id TEXT, seq INTEGER, kind TEXT, metadata TEXT, at REAL)')
        db.execute('CREATE TABLE character_run_items (run_id TEXT, item_id TEXT, kind TEXT, status TEXT, name TEXT, '
                   'summary TEXT, text TEXT, updated_at REAL)')
        db.executemany('INSERT INTO character_run_events VALUES (?,?,?,?,?)', [
            ('r1', 1, 'running', json.dumps({'backend': 'pi', 'model': 'fixture'}), 100.0),
            ('r1', 2, 'completed', json.dumps({'outcome': 'answered'}), 103.0)])
        db.executemany('INSERT INTO character_run_items VALUES (?,?,?,?,?,?,?,?)', [
            ('r1', 'r1:t1', 'tool_call', 'completed', 'read_file', 'path=a.md', '', 101.0),
            ('r1', 'r1:m2', 'assistant_text', 'completed', None, None, 'x' * 500, 102.0)])
        db.commit()
        lines = [line.split(' ', 1)[1] for line in dc.run_lines()]
        self.assertEqual(lines, ['run=r1 running backend=pi model=fixture', 'run=r1 item.tool_call completed read_file text=path=a.md',
                                 f'run=r1 item.assistant_text completed text={"x" * 400}…', 'run=r1 completed outcome=answered'])
        self.assertRegex(dc.run_lines()[0], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:40\.000[+-]\d\d:\d\d run=r1 ')

    def test_a_record_that_cannot_be_read_says_why(self):
        server = dc.http.server.ThreadingHTTPServer(('127.0.0.1', 0), dc.Handler)
        dc.threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        dc.STATE_DIR.mkdir(parents=True)
        dc.sqlite3.connect(dc.STATE_DIR / 'agentd.sqlite').close()
        connection = dc.http.client.HTTPConnection('127.0.0.1', server.server_address[1], timeout=5)
        connection.request('GET', '/api/log?component=trace', headers={'Host': f'127.0.0.1:{dc.PORT}'})
        body = connection.getresponse().read().decode()
        self.assertIn('no such table: trace_events', body)
        self.assertIn(str(dc.STATE_DIR / 'agentd.sqlite'), body)


    def frames(self, *records, partial=b''):
        dc.STATE_DIR.mkdir(parents=True, exist_ok=True)
        with dc.frame_log().open('ab') as f:
            for record in records:
                f.write(json.dumps(record, ensure_ascii=False).encode() + b'\n')
            f.write(partial)

    def test_frame_lines_show_each_frame_and_its_long_values_as_blocks(self):
        self.assertEqual(dc.frame_lines(), [])
        self.frames({'at': 'T1', 'dir': 'out', 'backend': 'Pi', 'pid': 7,
                     'frame': {'v': 1, 'type': 'query', 'run_id': 'r1', 'prompt': '第一行\n第二行', 'history': [{'role': 'user'}]}},
                    {'at': 'T2', 'dir': 'in', 'backend': 'Pi', 'pid': 7,
                     'frame': {'v': 1, 'seq': 3, 'type': 'text_delta', 'run_id': 'r1', 'text': '你好'}},
                    partial=b'{"at": "T3", "dir"')
        self.assertEqual(dc.frame_lines(), ['T1 → Pi pid=7 query run=r1 history=[{"role":"user"}]', '    prompt:', '    │ 第一行', '    │ 第二行',
                                            'T2 ← Pi pid=7 text_delta run=r1 text=你好'])
        with mock.patch.object(dc, 'FRAME_BLOCK_LINES', 1):
            self.assertEqual(dc.frame_lines()[3], f'    │ … 1 more lines in {dc.frame_log()}')

def closing_read_only(path):
    return dc.closing(dc.read_only(path))

class CleanupTest(unittest.TestCase):
    def test_ctrl_c_stops_the_shell_before_vite(self):
        stopped = []
        fakes = {name: mock.Mock(stop=lambda name=name: stopped.append(name)) for name in ('web', 'shell')}
        with mock.patch.dict(dc.COMPONENTS, fakes):
            dc.stop_all()
        self.assertEqual(stopped, ['shell', 'web'])

    def test_preparation_stops_the_process_group_and_a_running_shell_signals_its_lock_process(self):
        for phase, signalled in (('preparing', 'killpg'), ('running', 'kill')):
            with self.subTest(phase=phase):
                component = dc.Component('shell')
                component.phase, component.proc = phase, mock.Mock(pid=42)
                component.proc.poll.return_value = None
                with mock.patch.object(os, 'kill') as kill, mock.patch.object(os, 'killpg') as killpg:
                    component.stop()
                self.assertIn(mock.call(42, signal.SIGTERM), (killpg if signalled == 'killpg' else kill).call_args_list)
                killpg.assert_any_call(42, signal.SIGKILL)

    def test_child_exiting_during_sigterm_still_cleans_up_and_stops_web(self):
        shell, web = dc.Component('shell'), mock.Mock()
        shell.phase, shell.proc = 'running', mock.Mock(pid=42)
        shell.proc.poll.return_value = None
        with mock.patch.dict(dc.COMPONENTS, shell=shell, web=web), \
                mock.patch.object(os, 'kill', side_effect=ProcessLookupError), mock.patch.object(os, 'killpg') as killpg:
            dc.stop_all()
        killpg.assert_any_call(42, signal.SIGKILL)
        web.stop.assert_called_once()

    @unittest.skipIf(sys.platform == 'win32', 'process groups and SIGTERM are POSIX')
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

    def test_config_names_efw_and_the_agentd_python(self):
        venv = dc.MAIN / 'agent/.venv/Scripts/python.exe'
        with mock.patch.dict(os.environ, AGENTD_PYTHON='C:\\py\\python.exe'):
            config = dc.shell_config(None, Path('/w/a'), Path('/w/r'), 'win32')
            self.assertEqual(config['avatar_executable'], str(Path('/w/r/private/renderer/windows/build/efw.exe')))
            self.assertEqual(config['avatar_app'], str(Path('/w/r/private/renderer/windows/build')))
            self.assertEqual(config['python'], 'C:\\py\\python.exe')
            with mock.patch.object(dc, 'PYTHON', 'D:\\other\\python.exe'):
                self.assertEqual(dc.shell_config(None, Path('/w/a'), Path('/w/r'), 'win32')['python'], 'D:\\other\\python.exe')
            # macOS keeps the main checkout's venv.
            self.assertEqual(dc.shell_config(None, Path('/w/a'), Path('/w/r'), 'darwin')['python'], str(dc.MAIN / 'agent/.venv/bin/python'))
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('AGENTD_PYTHON', None)
            with mock.patch.object(Path, 'exists', lambda p: p == venv):
                self.assertEqual(dc.shell_config(None, Path('/w/a'), Path('/w/r'), 'win32')['python'], str(venv))
            with mock.patch.object(Path, 'exists', lambda p: False), self.assertRaisesRegex(ValueError, '--python'):
                dc.shell_config(None, Path('/w/a'), Path('/w/r'), 'win32')

    def test_catalog_option_names_the_library(self):
        with mock.patch.object(dc, 'CATALOG', 'C:\\lib\\current.json'):
            self.assertEqual(dc.shell_config(None, Path('/w/a'), Path('/w/r'), 'darwin')['character_catalog'], 'C:\\lib\\current.json')

    def test_release_renderer_changes_nothing(self):
        with mock.patch.dict(os.environ, AGENTD_PYTHON='C:\\py\\python.exe'):
            debug = dc.shell_config(None, Path('/w/a'), Path('/w/r'), 'win32')
            with mock.patch.object(dc, 'RENDERER_BUILD', 'release'):
                self.assertEqual(dc.shell_config(None, Path('/w/a'), Path('/w/r'), 'win32'), debug)

    def test_shell_command_runs_electron_exe_without_the_gpu_lock(self):
        checkout = Path('/w/tree')
        command = dc.shell_command(checkout, ['--no-push-to-talk'], 'win32')
        self.assertEqual(command[0], checkout / 'app/electron/node_modules/electron/dist/electron.exe')
        self.assertNotIn(dc.ROOT / 'tools/platform/gpu-lock.sh', command)
        self.assertEqual(command[-1], '--no-push-to-talk')

    def test_web_runs_vite_through_npx_cmd(self):
        web = Path(self.tmp.name, 'w')
        web.joinpath('web').mkdir(parents=True)
        steps = dc.Component('web').steps(web, 'win32')
        self.assertEqual([s[0][:2] for s in steps], [['npm.cmd', 'ci'], ['npx.cmd', 'vite']])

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
        self.assertIsNone(dc.check_isolated(*ok, 48790, [], home, 'win32', env))
        self.assertIsNone(dc.check_isolated('C:\\Users\\u\\AppData\\Roaming\\Agentic Complex Dev', ok[1], 48790, [], home, 'win32', env))
        for support in ('c:\\users\\u\\appdata\\roaming\\agentic complex', 'C:\\Users\\u\\AppData\\Roaming\\Agentic Complex\\x',
                        'C:/Users/u/AppData/Local/Agentic Complex/agentd'):
            with self.subTest(support=support), self.assertRaises(dc.Refused):
                dc.check_isolated(support, ok[1], 48790, [], home, 'win32', env)
        # Without APPDATA and LOCALAPPDATA, the same directories under the home directory.
        with self.assertRaises(dc.Refused):
            dc.check_isolated(ok[0], 'C:\\Users\\u\\AppData\\Local\\Agentic Complex\\agentd', 48790, [], home, 'win32', {})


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

    def test_passes_when_every_step_is_reached(self):
        code, out, fakes, stop_all = self.run_check({'web_listening', 'shell_running', 'agentd_ready', 'renderer_hello'})
        self.assertEqual(code, 0)
        self.assertRegex(out[-1], r'^DEV-CONSOLE-CHECK pass: vite, builds, agentd health, renderer hello in \d+ s$')
        stop_all.assert_called_once()
        self.assertEqual(fakes['shell'].start.call_args.args[1], dc.SHELL_ARGS + ['--quit-after', '5'])
        # A temporary support dir, logs included, removed after a pass.
        self.assertEqual(dc.SUPPORT_DIR, self.check / 'support')
        self.assertEqual(fakes['web'].log, self.check / 'web.log')
        self.assertFalse(self.check.exists())
        self.assertEqual(self.catalog, str(dc.DEV_LIBRARY / 'current.json'))

    def test_fails_at_the_first_step_not_reached(self):
        code, out, _, stop_all = self.run_check({'web_listening', 'shell_running'})
        self.assertEqual(code, 1)
        self.assertEqual(out[-1], f'DEV-CONSOLE-CHECK fail at agentd health (not within 0.2 s); passed vite, builds; logs in {self.check}')
        self.assertTrue(self.check.exists())
        stop_all.assert_called_once()

    def test_fails_when_a_component_stops(self):
        code, out, _, _ = self.run_check({'web_listening'}, phase='failed(exit 1)')
        self.assertEqual(code, 1)
        self.assertIn('fail at builds (web failed(exit 1), shell failed(exit 1))', out[-1])

    def test_without_the_renderer_it_does_not_wait_for_its_hello(self):
        with mock.patch.object(dc, 'renderer_sources', lambda checkout: False):
            code, out, _, _ = self.run_check({'web_listening', 'shell_running', 'agentd_ready'})
        self.assertEqual(code, 0)
        self.assertRegex(out[-1], r'^DEV-CONSOLE-CHECK pass: vite, builds, agentd health in \d+ s$')

    def test_needs_a_character_library(self):
        code, out, fakes, _ = self.run_check(set(), catalog=False)
        self.assertEqual(code, 1)
        self.assertIn('fail at character library', out[-1])
        fakes['shell'].start.assert_not_called()


UNITTEST_LOG = """\
..F.
======================================================================
FAIL: test_a_held_back_report (test_daemon_audit_fixes.HeldReportTest.test_a_held_back_report)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/w/agent/agentd/tests/test_daemon_audit_fixes.py", line 106, in test_a_held_back_report
    self.assertEqual(len(produced), 1)
AssertionError: 2 != 1

----------------------------------------------------------------------
Ran 6 tests in 3.534s

FAILED (failures=1)
"""

TAP_LOG = """\
TAP version 13
# Subtest: the shell starts in the display language config.json names
not ok 1 - the shell starts in the display language config.json names
  ---
  duration_ms: 30017.02
  error: 'no config error in /tmp/e2e-language/logs/companion.log'
  code: 'ERR_ASSERTION'
  ...
# Subtest: agentd starts as the configured character
ok 2 - agentd starts as the configured character
  ---
  duration_ms: 2302.67
  ...
"""

PLAYWRIGHT_LOG = """\
  ✓  317 [chromium] › tests/e2e/today.spec.ts:1:1 › a passing test that says failed in its name (1.1s)
  ✘  318 [chromium] › tests/e2e/today.spec.ts:7:1 › a row opens the tasks page (5.9s)


  1) [chromium] › tests/e2e/today.spec.ts:7:1 › a row opens the tasks page

    Error: expect(locator).toHaveAttribute(expected) failed

    Expected: "ask"
    Received: "err"

  1 failed
    [chromium] › tests/e2e/today.spec.ts:7:1 › a row opens the tasks page
  329 passed (2.0m)
"""

VITEST_LOG = """\
 ✓ tests/unit/a.test.tsx (3 tests)
⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  tests/unit/home.test.tsx > home tiles > names the keys by the registry
AssertionError: expected 9 to be 10

 ❯ tests/unit/home.test.tsx:41:22

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯

 FAIL  tests/unit/onboarding-page.test.tsx > onboarding page > walks the four steps
Error: timed out

 Test Files  2 failed | 315 passed (317)
"""


class FailureExcerptTest(unittest.TestCase):
    """The failing parts of a suite's log, in the formats the gate's suites write."""

    def excerpt(self, text):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp, 'suite.log')
            log.write_text(text, encoding='utf-8')
            return dc.failure_excerpt(log)

    def test_unittest_keeps_the_failure_through_its_assertion_and_not_the_count(self):
        out = self.excerpt(UNITTEST_LOG)
        self.assertIn('FAIL: test_a_held_back_report', out)
        self.assertIn('AssertionError: 2 != 1', out)
        self.assertNotIn('Ran 6 tests', out)

    def test_tap_keeps_the_not_ok_block_and_not_the_passing_one(self):
        out = self.excerpt(TAP_LOG)
        self.assertIn('no config error in /tmp/e2e-language/logs/companion.log', out)
        self.assertNotIn('agentd starts as the configured character', out)

    def test_playwright_keeps_the_numbered_failure_and_not_a_passing_line_that_says_failed(self):
        out = self.excerpt(PLAYWRIGHT_LOG)
        self.assertIn('Received: "err"', out)
        self.assertNotIn('a passing test that says failed', out)
        self.assertNotIn('329 passed', out)

    def test_vitest_keeps_each_failed_test_and_stops_at_the_totals(self):
        out = self.excerpt(VITEST_LOG)
        self.assertIn('expected 9 to be 10', out)
        self.assertIn('Error: timed out', out)
        self.assertNotIn('Test Files', out)

    def test_a_log_without_a_failure_line_shows_its_last_lines(self):
        text = ''.join(f'violation {n}\n' for n in range(100))
        out = self.excerpt(text).splitlines()
        self.assertEqual((out[0], out[-1], len(out)), ('violation 60', 'violation 99', dc.FAILURE_LINES))

    def test_a_long_block_is_cut_and_many_blocks_are_counted(self):
        out = self.excerpt('FAIL: a\n' + ''.join(f'line {n}\n' for n in range(500))).splitlines()
        self.assertEqual(len(out), dc.FAILURE_LINES)
        many = ''.join(f'FAIL: test_{n}\ntrace {n}\n' for n in range(dc.FAILURE_BLOCKS + 5))
        out = self.excerpt(many)
        self.assertIn(f'FAIL: test_{dc.FAILURE_BLOCKS - 1}', out)
        self.assertNotIn(f'FAIL: test_{dc.FAILURE_BLOCKS}\n', out)
        self.assertIn('5 more', out)

    def test_a_directory_shows_each_module_log_that_failed_under_its_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'test_a.py.log').write_text('....\nOK\n', encoding='utf-8')
            (Path(tmp) / 'test_b.py.log').write_text(UNITTEST_LOG, encoding='utf-8')
            out = dc.failure_excerpt(Path(tmp))
        self.assertIn('test_b.py.log', out)
        self.assertIn('AssertionError: 2 != 1', out)
        self.assertNotIn('test_a.py.log', out)


LAND_LOG = """\
== run 1: {a} on main {m}
gate-daemon: linked inputs and agent/.venv into /w/land-batch
SELECT: 23 of 48 suites for 50 changed files since main
WEB-VISUAL 329 passed 1 failed
logs: {logs}
receipt: /w/land-batch/.local/gate-receipts/dev/r1.json
GATE FAIL
== run 2: {b} on main {m}
gate-daemon: linked inputs and agent/.venv into /w/land-batch
receipt: /w/land-batch/.local/gate-receipts/dev/r2.json
GATE PASS
== run 3: {c} on main {m}
gate-daemon: linked inputs and agent/.venv into /w/land-batch
"""


class GateTest(Paths):
    """What the console's gate page reads from the gate's records in the main checkout."""

    def setUp(self):
        super().setUp()
        self.main = Path(self.tmp.name, 'main')
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.main)], check=True)
        self.shas = []
        for n in range(3):
            subprocess.run(['git', '-C', str(self.main), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q',
                            '--allow-empty', '-m', f'commit {n}'], check=True)
            self.shas.append(subprocess.check_output(['git', '-C', str(self.main), 'rev-parse', 'HEAD'], text=True).strip())
        for name, value in {'MAIN': self.main, 'GATE_STATUS': self.main / '.local/gate-daemon/status.json',
                            'GATE_DAEMON_LOGS': self.main / '.local/gate-daemon/logs',
                            'LAND_LOGS': self.main / '.local/gate-logs', 'RECEIPTS': self.main / '.local/gate-receipts',
                            'LOCK_DIR': Path(self.tmp.name, 'locks')}.items():
            p = mock.patch.object(dc, name, value)
            p.start()
            self.addCleanup(p.stop)
        dc.commits_since.cache_clear()
        # gate.py keeps a failed run's logs in a host-gate.* directory of the temp dir.
        self.gate_logs = Path(tempfile.mkdtemp(prefix='host-gate.'))
        self.addCleanup(shutil.rmtree, self.gate_logs, ignore_errors=True)
        (self.gate_logs / 'web-visual.log').write_text(PLAYWRIGHT_LOG, encoding='utf-8')
        dc.LAND_LOGS.mkdir(parents=True)
        self.land_log = dc.LAND_LOGS / 'land-a-1.log'

    def receipt(self, name, suites):
        path = dc.RECEIPTS / 'dev' / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({'suites': suites}), encoding='utf-8')

    def land(self, **extra):
        shas = dict(a=self.shas[1], b=self.shas[2], c=self.shas[2], m=self.shas[0], logs=self.gate_logs)
        self.land_log.write_text(LAND_LOG.format(**shas), encoding='utf-8')
        self.receipt('r1.json', [
            {'id': 'web-visual', 'status': 'FAIL', 'seconds': 120.5, 'tests': None, 'failures': 1, 'cached': None,
             'lines': ['WEB-VISUAL 329 passed 1 failed'], 'log': 'web-visual.log'},
            {'id': 'web-unit', 'status': 'PASS', 'seconds': 40.0, 'tests': 3943, 'failures': 0, 'cached': 'abc',
             'lines': [], 'log': 'web-unit.log'}])
        self.receipt('r2.json', [])

    def test_a_land_batch_is_its_runs_with_commits_result_and_suites(self):
        self.land()
        runs = dc.gate_state()['land']['runs']
        self.assertEqual([(r['n'], r['result']) for r in runs], [(1, 'FAIL'), (2, 'PASS'), (3, None)])
        self.assertEqual([c['subject'] for c in runs[0]['commits']], ['commit 1'])
        self.assertEqual([c['subject'] for c in runs[1]['commits']], ['commit 2', 'commit 1'])
        red, green = runs[0]['suites']
        self.assertEqual((red['id'], red['status'], red['log']), ('web-visual', 'FAIL', str(self.gate_logs / 'web-visual.log')))
        self.assertEqual((green['status'], green['cached']), ('PASS', True))
        self.assertEqual(runs[2]['suites'], [])

    def test_the_newest_land_log_is_the_batch(self):
        self.land()
        older = dc.LAND_LOGS / 'land-old.log'
        older.write_text('== run 1: x on main y\nGATE PASS\n', encoding='utf-8')
        os.utime(older, (1, 1))
        self.assertEqual(dc.gate_state()['land']['log'], str(self.land_log))

    def test_a_newer_land_log_without_a_run_leaves_the_batch_that_runs(self):
        self.land()
        os.utime(self.land_log, (1, 1))
        # A concurrent request's own gate run before it joins the batch.
        (dc.LAND_LOGS / 'land-b-2.log').write_text('receipt: x\nGATE PASS\n', encoding='utf-8')
        land = dc.gate_state()['land']
        self.assertEqual((land['log'], len(land['runs'])), (str(self.land_log), 3))

    def test_a_null_verdict_in_the_daemon_status_is_no_run(self):
        dc.GATE_STATUS.parent.mkdir(parents=True, exist_ok=True)
        dc.GATE_STATUS.write_text(json.dumps({'verified': self.shas[2], 'last': None, 'last_red': None}), encoding='utf-8')
        self.assertEqual(dc.gate_state()['daemon_runs'], [])

    def test_no_gate_records_is_an_empty_state_not_an_error(self):
        shutil.rmtree(dc.LAND_LOGS)
        state = dc.gate_state()
        self.assertEqual((state['land'], state['daemon']), (None, {}))
        self.assertEqual(state['main']['subject'], 'commit 2')

    def test_the_daemon_runs_come_from_its_receipts(self):
        folder = dc.GATE_DAEMON_LOGS / 'abc-rerun'
        folder.mkdir(parents=True)
        (folder / 'gate-receipt.json').write_text(json.dumps({'suites': [
            {'id': 'agentd-unit', 'status': 'FAIL', 'seconds': 9, 'tests': 5, 'failures': 1, 'cached': None, 'lines': [],
             'log': 'agentd-unit/'}]}), encoding='utf-8')
        dc.GATE_STATUS.parent.mkdir(parents=True, exist_ok=True)
        dc.GATE_STATUS.write_text(json.dumps({
            'verified': self.shas[2], 'current': {'sha': self.shas[2], 'kind': 'verify', 'started_at': 'now'},
            'last_red': {'sha': self.shas[1], 'suites': ['agentd-unit'], 'receipt': str(folder / 'gate-receipt.json')}}),
            encoding='utf-8')
        state = dc.gate_state()
        self.assertEqual(state['daemon']['verified'], self.shas[2])
        self.assertEqual(state['daemon']['current']['kind'], 'verify')
        [run] = state['daemon_runs']
        self.assertEqual((run['sha'], run['suites'][0]['log']), (self.shas[1], str(folder / 'agentd-unit')))

    def test_locks_list_each_holder_and_how_many_wait(self):
        tickets = [dict(label='gate dev x', pid=1, since='t', holding=True), dict(label='gate dev y', pid=2, since='t', holding=False)]
        with mock.patch.object(dc.fifo_lock, 'queue', lambda name, directory=None: tickets if name == 'gate' else []):
            locks = {lock['name']: lock for lock in dc.gate_state()['locks']}
        self.assertEqual((locks['gate']['holders'], locks['gate']['waiting']), ([{'label': 'gate dev x', 'since': 't', 'pid': 1}], 1))
        self.assertEqual((locks['land']['holders'], locks['land']['waiting']), ([], 0))

    def test_only_a_gate_log_dir_or_a_daemon_receipt_dir_is_served(self):
        dc.GATE_DAEMON_LOGS.mkdir(parents=True)
        inside = dc.GATE_DAEMON_LOGS / 'x.log'
        inside.write_text('FAIL: a\n', encoding='utf-8')
        self.assertTrue(dc.gate_log_allowed(inside))
        self.assertTrue(dc.gate_log_allowed(self.gate_logs / 'web-visual.log'))
        for refused in ('/etc/passwd', str(dc.GATE_DAEMON_LOGS / '..' / '..' / '..' / '.git/config'),
                        str(self.gate_logs / '..' / 'other' / 'x.log'), str(self.gate_logs / '..' / '..' / '..' / 'etc/passwd')):
            self.assertFalse(dc.gate_log_allowed(refused), refused)

    def test_the_failure_route_serves_an_allowed_log_and_says_gone_for_a_deleted_one(self):
        server = dc.http.server.ThreadingHTTPServer(('127.0.0.1', 0), dc.Handler)
        dc.threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def get(path):
            connection = dc.http.client.HTTPConnection('127.0.0.1', server.server_address[1], timeout=5)
            connection.request('GET', path, headers={'Host': f'127.0.0.1:{dc.PORT}'})
            response = connection.getresponse()
            return response.status, response.read()
        log = dc.GATE_DAEMON_LOGS / 'x.log'
        log.parent.mkdir(parents=True)
        log.write_text(UNITTEST_LOG, encoding='utf-8')
        quoted = dc.urllib.parse.quote(str(log))
        status, body = get('/api/gate/failure?log=' + quoted)
        self.assertEqual(status, 200)
        self.assertIn(b'AssertionError: 2 != 1', body)
        log.unlink()
        self.assertEqual(get('/api/gate/failure?log=' + quoted)[0], 404)
        self.assertEqual(get('/api/gate/failure?log=' + dc.urllib.parse.quote('/etc/passwd'))[0], 403)


if __name__ == '__main__':
    unittest.main()
