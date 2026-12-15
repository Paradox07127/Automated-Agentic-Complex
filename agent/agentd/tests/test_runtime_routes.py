"""Per-purpose kernel routes: the sessions each purpose builds, the readiness /character/runtime reports for them, and
a semantic run on a route that cannot run."""
import cProfile
import io
import json
from pathlib import Path
import pstats
import statistics
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler
from brain.egress import EgressPolicy
from character_agent.harness.discovery import DiscoveryService
from character_agent.integration import CharacterAgentController
from character_agent.routes import http
from character_agent.services.settings import DEFAULTS, ROUTES, RuntimeSettings
from daemon.agentd_server import AgentdServer
import test_character_agent_semantic as semantic_fixture
from test_character_agent_runtime import FakeSession

from support import enable_plugins

PORT = 48810


def route(backend, model=None, effort=None, acp_agent=None):
    return {'backend': backend, 'acp_agent': acp_agent, 'model': model, 'effort': effort}


class RuntimeRouteTests(unittest.TestCase):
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
        self.rows = [self.found('codex', True)]
        self.controller.discovery = SimpleNamespace(scan=lambda refresh=False: {'runtimes': self.rows, 'scanned_at': 0})
        # Without a bundled pi, the unsaved default auto-selects the logged-in local Codex these tests drive.
        missing = str(self.root / 'no-pi')
        pi = patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(missing, missing))
        pi.start(); self.addCleanup(pi.stop)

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
        return int(headers.split()[1]), json.loads(response)

    def put(self, change):
        code, reply = self.request('PUT', change)
        self.assertEqual(code, 200, reply)
        return reply

    @staticmethod
    def found(backend, authenticated):
        return {'backend': backend, 'runtime_source': 'local_cli', 'path': '/synthetic/local_cli/' + backend,
                'version': 'test', 'entry_supported': True, 'boundary_verified': True, 'authenticated': authenticated}

    def sessions(self):
        """(backend, model, effort) of the foreground, side and background sessions."""
        configs, payloads = [], []

        class Runtime:
            def __init__(self, *args, model, effort=None, **kwargs):
                self.model, self.effort = model, effort

            def run(self, **kwargs): raise RuntimeError('synthetic_stop')

            def close(self): pass

        jobs = SimpleNamespace(start=lambda: None, store=SimpleNamespace(
            submit=lambda title, payload, goal_id, **_: payloads.append(payload) or {'job_id': 'job-1'}))
        with patch.object(self.controller, '_session_factory_bound',
                          side_effect=lambda config, actor_id=None, spoken=False: configs.append(config)), \
             patch('character_agent.integration.PersonalAgentRuntime', Runtime), \
             patch.object(self.controller, '_prepare', side_effect=lambda *args, runtime, **options: None), \
             patch.object(self.controller, 'jobs', jobs):
            self.controller.submit_job('work', 'synthetic work', 'synthetic work')
            self.controller.runtime = None
            try:
                self.controller._ensure_runtime()
            finally:
                self.controller.runtime = None
            self.controller.prepare('side-1', 'hi', threading.Event(), 1, 'text', {}, side=True)
            job = {'job_id': 'job-1', 'run_id': 'run-1', 'payload': payloads[0], 'generation': 0,
                   'conversation_id': None, 'previous_run_id': None}
            with self.assertRaisesRegex(RuntimeError, 'synthetic_stop'):
                self.controller._execute_job(job, threading.Event())
        self.assertNotIn('_turn_effort', payloads[0]['config'])
        return [(config['backend'], self.controller._model(config), config.get('_turn_effort')) for config in configs]

    def test_chat_and_background_routes_reach_their_own_sessions(self):
        self.assertEqual(self.sessions(), [('codex', 'default', None), ('codex', 'default', None), ('codex', 'default', None)])
        self.put({'model': 'base-model'})
        self.assertEqual(self.sessions(), [('codex', 'base-model', None)] * 3)
        for chat, background, expected in (
                (route('codex', 'fast-model'), route('codex', 'deep-model', 'high'),
                 [('codex', 'fast-model', None)] * 2 + [('codex', 'deep-model', 'high')]),
                (route('codex', None, 'inherit'), route('codex', None, 'medium'),
                 [('codex', 'base-model', None)] * 2 + [('codex', 'base-model', 'medium')]),
                (route('codex', None, 'high'), route('codex', None, 'inherit'),
                 [('codex', 'base-model', 'high')] * 2 + [('codex', 'base-model', None)])):
            with self.subTest(chat=chat, background=background):
                self.put({'routes': {'chat': chat, 'background': background}})
                self.assertEqual(self.sessions(), expected)
        self.put({'routes': {}})
        self.assertEqual(self.sessions(), [('codex', 'base-model', None)] * 3)

    def test_foreground_and_side_runs_use_the_chat_route_kernel(self):
        self.rows.append(self.found('claude', True))
        self.put({'backend': 'codex', 'runtime_source': 'local', 'model': 'base-model',
                  'routes': {'chat': route('claude', 'sonnet', 'high')}})
        self.assertEqual(self.sessions(), [('claude', 'sonnet', 'high')] * 2 + [('codex', 'base-model', None)])
        self.put({'routes': {'chat': route('claude')}})
        self.assertEqual(self.sessions(), [('claude', '', None)] * 2 + [('codex', 'base-model', None)])

    def test_runtime_reply_reports_every_route_and_whether_its_kernel_is_ready(self):
        code, reply = self.request('GET')
        self.assertEqual(code, 200)
        expected = {purpose: {**route('codex'), 'follows_main': True, 'ready': True, 'error': None} for purpose in ROUTES}
        self.assertEqual(reply['routes'], expected)
        chat, judge = route('codex', 'fast-model'), route('claude', 'sonnet', 'low')
        reply = self.put({'routes': {'chat': chat, 'judge': judge}})
        self.assertEqual(RuntimeSettings(self.root).snapshot()['routes'], {'chat': chat, 'judge': judge})
        chat_wire = {**chat, 'follows_main': False, 'ready': True, 'error': None}
        self.assertEqual(reply['routes'], {
            **expected,
            'chat': chat_wire,
            'judge': {**judge, 'follows_main': False, 'ready': False, 'error': 'runtime_missing'}})
        self.assertEqual(set(reply) - {'routes'}, set(self.request('GET')[1]) - {'routes'})
        self.rows.append(self.found('claude', False))
        self.assertEqual(self.request('GET')[1]['routes']['judge'],
                         {**judge, 'follows_main': False, 'ready': False, 'error': 'native_login_required'})
        self.rows[-1] = self.found('claude', True)
        self.assertEqual(self.request('GET')[1]['routes']['judge'], {**judge, 'follows_main': False, 'ready': True, 'error': None})
        self.rows[:] = [self.found('claude', True)]
        reply = self.request('GET')[1]
        self.assertEqual((reply['ready'], reply['error']), (False, 'runtime_missing'))
        self.assertEqual((reply['routes']['memory']['ready'], reply['routes']['memory']['error']), (False, 'runtime_missing'))
        self.assertTrue(reply['routes']['judge']['ready'])
        for purpose in ROUTES:
            self.assertEqual(set(reply['routes'][purpose]),
                             {'backend', 'acp_agent', 'model', 'effort', 'follows_main', 'ready', 'error'})
        self.assertNotIn('front_model', reply)
        self.assertLessEqual(set(DEFAULTS), set(reply))

    def test_a_route_that_keeps_the_agents_own_tools_off_allows_any_acp_agent(self):
        agents = [{'id': agent, 'name': agent, 'source': 'local', 'command': ['/synthetic/' + agent, 'acp']}
                  for agent in ('goose', 'opencode')]
        found = patch('character_agent.harness.acp_agents.find_local', return_value=agents)
        found.start(); self.addCleanup(found.stop)
        ready = {'ready': True, 'error': None}
        reply = self.put({'routes': {purpose: route('acp', acp_agent='goose') for purpose in ROUTES}})
        self.assertEqual({purpose: {key: value[key] for key in ('ready', 'error')} for purpose, value in reply['routes'].items()},
                         {purpose: ready for purpose in ROUTES})
        self.assertIsNone(self.controller.route_error(RuntimeSettings.route(self.controller.settings.snapshot(), 'judge')))
        reply = self.put({'routes': {'judge': route('acp', acp_agent='opencode')}})
        self.assertEqual({key: reply['routes']['judge'][key] for key in ('acp_agent', 'ready', 'error')},
                         {'acp_agent': 'opencode', **ready})
        reply = self.put({'backend': 'acp', 'acp_agent': 'goose', 'runtime_source': 'local', 'auth_source': 'existing_login',
                          'routes': {}})
        self.assertEqual((reply['ready'], reply['routes']['chat']['ready']), (True, True))
        self.assertEqual({key: reply['routes']['memory'][key] for key in ('follows_main', 'ready', 'error')},
                         {'follows_main': True, **ready})

    def test_without_a_character_the_kernel_itself_is_checked_first(self):
        self.controller.server.no_character = True
        self.put({'backend': 'codex', 'runtime_source': 'local', 'routes': {}})
        self.assertEqual(self.request('GET')[1]['error'], 'character_context_unavailable')
        self.assertIsNone(self.controller.route_error(self.controller.settings.snapshot()))
        self.rows[:] = [self.found('codex', False)]
        self.assertEqual(self.request('GET')[1]['error'], 'native_login_required')
        self.assertEqual(self.controller.route_error(self.controller.settings.snapshot()), 'native_login_required')

    def test_a_background_job_waits_for_the_background_route_not_the_main_kernel(self):
        self.rows.append(self.found('claude', True))
        self.put({'backend': 'codex', 'runtime_source': 'local', 'routes': {'background': route('claude')}})
        payloads = []
        jobs = SimpleNamespace(start=lambda: None, store=SimpleNamespace(
            submit=lambda title, payload, goal_id, **_: payloads.append(payload) or {'job_id': 'job-1'}))
        self.rows[:] = [self.found('claude', False)]
        with patch.object(self.controller, 'jobs', jobs), self.assertRaisesRegex(ValueError, 'native_login_required'):
            self.controller.submit_job('work', 'synthetic work', 'synthetic work')
        self.rows[:] = [self.found('claude', True)]
        with patch.object(self.controller, 'jobs', jobs):
            self.controller.submit_job('work', 'synthetic work', 'synthetic work')
        self.assertEqual(payloads[0]['config']['backend'], 'codex')


    def test_desktop_task_checks_and_runs_on_the_computer_route(self):
        self.rows.append(self.found('claude', True))
        self.put({'backend': 'codex', 'runtime_source': 'local', 'model': 'base-model',
                  'routes': {'computer': route('claude', 'sonnet')}})
        checked, ran = [], []
        self.server.computer_control = object()
        with patch.object(self.controller, '_can_run_desktop_task',
                          side_effect=lambda config, bridge: checked.append(config['backend']) or ('act',)), \
             patch.object(self.controller.tools, 'verdict'), \
             patch('tool_gateway.computer_toolset.run_desktop_task',
                   side_effect=lambda bridge, args, *, config, **_: ran.append((config['backend'], config['model'])) or {}):
            self.controller._native('desktop_task', {'goal': 'synthetic'}, run_id='run-1', is_current=lambda: True)
        self.assertEqual(checked, ['claude'])
        self.assertEqual(ran, [('claude', 'sonnet')])

    def test_computer_use_is_reported_from_the_computer_route_without_an_api_key(self):
        self.put({'routes': {'computer': route('codex')}})
        self.server.computer_control = object()
        for enabled, expected in ((True, {'implemented': True, 'via': 'kernel_sub_run'}),
                                  (False, {'implemented': False, 'reason': 'computer_route_unavailable'})):
            with self.subTest(enabled=enabled), patch('tool_gateway.desktop.status', return_value={'enabled': enabled}):
                reply = self.controller.public()
                self.assertEqual((reply['auth_source'], reply['routes']['computer']['backend']), ('existing_login', 'codex'))
                self.assertEqual(reply['capabilities']['features']['native_computer_use'], expected)

    def test_a_chat_line_waits_for_the_chat_route_not_the_main_kernel(self):
        self.rows.append(self.found('claude', True))
        self.put({'backend': 'codex', 'runtime_source': 'local', 'routes': {'chat': route('claude')}})
        lines = []
        with patch.object(self.server, '_run_character_line', side_effect=lambda *args, **kwargs: lines.append(args[0])):
            self.rows[:] = [self.found('claude', True)]
            self.assertFalse(self.controller.public()['ready'])
            status, body = self.server.say('整理资料')
            self.assertEqual((status, body.get('runtime')), (202, 'claude'), body)
            self.assertEqual(self.server._line_lane(), 'kernel')
            self.rows[:] = [self.found('codex', True), self.found('claude', False)]
            self.assertTrue(self.controller.public()['ready'])
            self.assertIsNone(self.server._line_lane())
            self.assertEqual(self.server.say('整理资料'), (503, {'error': 'native_login_required', 'runtime': 'claude'}))

    def test_partial_runtime_put_preserves_every_omitted_effective_setting(self):
        for setup in (None, {'model': 'chosen-model', 'executable': '/synthetic/local_cli/codex',
                             'interactive_tools': False, 'history_retention': '7d', 'max_budget_usd': 2.5,
                             'workspace_dir': '/synthetic/workspace', 'reply_language': 'ja'}):
            with self.subTest(saved=setup is not None):
                if setup is not None:
                    self.put(setup)
                code, before = self.request('GET')
                self.assertEqual(code, 200)
                if setup is None:
                    self.assertEqual(before['runtime_source'], 'local')
                changes = {'max_budget_usd': 3.0}
                updated = self.put(changes)
                code, after = self.request('GET')
                self.assertEqual(code, 200)
                # The reply's routes add readiness to the saved ones.
                expected = {**{key: before[key] for key in DEFAULTS if key != 'routes'}, **changes}
                self.assertEqual({key: updated[key] for key in expected}, expected)
                self.assertEqual({key: after[key] for key in expected}, expected)
                self.assertEqual(RuntimeSettings(self.root).snapshot(), {**expected, 'routes': {}})


class SemanticRouteTests(unittest.TestCase):
    setUp = semantic_fixture.SemanticTests.setUp
    tearDown = semantic_fixture.SemanticTests.tearDown
    factory = semantic_fixture.SemanticTests.factory

    def recorded(self):
        configs = []

        def factory(tools, config, **kwargs):
            configs.append({**config, 'native_tools': kwargs.get('native_tools', True)})
            return FakeSession(lambda *args: iter([{'type': 'result', 'success': True, 'final_text': '{"ok": true}',
                                                    'model': 'fixture-model'}]))
        return configs, patch.object(self.c, '_session_factory', side_effect=factory)

    def test_semantic_run_builds_its_session_on_its_route(self):
        self.c.settings.save({'backend': 'codex', 'runtime_source': 'local', 'model': 'base-model', 'routes': {
            'judge': route('claude', 'sonnet'), 'understand': route('pi', 'gpt-5.5', 'high')}})
        self.c.discovery = SimpleNamespace(scan=lambda refresh=False: {'runtimes': [], 'scanned_at': 0})
        configs, factory = self.recorded()
        with factory:
            results = [self.c.semantic.run(purpose, '返回JSON', {}) for purpose in ('review', 'observation_interpret', 'memory_extract')]
        self.assertEqual([(r['backend'], r['value']) for r in results], [('claude', {'ok': True}), ('pi', {'ok': True}),
                                                                        ('codex', {'ok': True})])
        self.assertEqual([(c['backend'], c['runtime_source'], c['model'], c['_semantic_effort']) for c in configs],
                         [('claude', 'local', 'sonnet', 'medium'), ('pi', 'bundled', 'gpt-5.5', 'high'),
                          ('codex', 'local', 'base-model', 'medium')])

    def test_semantic_purposes_keep_their_own_effort_when_the_main_effort_is_set(self):
        self.c.settings.save({'backend': 'codex', 'runtime_source': 'local', 'model': 'base-model', 'effort': 'xhigh',
                              'routes': {'understand': route('codex', None, 'max')}})
        self.c.discovery = SimpleNamespace(scan=lambda refresh=False: {'runtimes': [], 'scanned_at': 0})
        configs, factory = self.recorded()
        with factory:
            for purpose in ('review', 'memory_extract', 'observation_interpret', 'thought'):
                self.c.semantic.run(purpose, '返回JSON', {})
        self.assertEqual([(c['_semantic_effort'], c['_turn_effort']) for c in configs],
                         [('medium', 'xhigh'), ('medium', 'xhigh'), ('max', 'max'), ('low', 'xhigh')])

    def test_semantic_run_on_a_route_that_cannot_run_fails_with_its_error_and_never_runs_the_main_kernel(self):
        self.c.settings.save({'backend': 'codex', 'runtime_source': 'local', 'routes': {'judge': route('claude')}})
        self.c.session_factory_override = None
        rows = [RuntimeRouteTests.found('codex', True)]
        self.c.discovery = SimpleNamespace(scan=lambda refresh=False: {'runtimes': rows, 'scanned_at': 0})
        configs, factory = self.recorded()
        with factory:
            with self.assertRaisesRegex(ValueError, '^runtime_missing$'):
                self.c.semantic.run('proactive_decide', '返回JSON', {})
            rows.append(RuntimeRouteTests.found('claude', False))
            with self.assertRaisesRegex(ValueError, '^native_login_required$'):
                self.c.semantic.run('facing_decide', '返回JSON', {})
            self.assertEqual(self.c.public()['routes']['judge']['error'], 'native_login_required')
            self.assertEqual(configs, [])
            self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {})['backend'], 'codex')
        self.assertEqual([c['backend'] for c in configs], ['codex'])
        self.assertEqual(self.db.execute('SELECT purpose,outcome FROM semantic_attempts ORDER BY rowid').fetchall(),
                         [('memory_extract', 'succeeded')])

    def test_semantic_run_following_a_main_acp_agent_without_vendor_lock_runs_locked(self):
        agents = [{'id': agent, 'name': agent, 'source': 'local', 'command': ['/synthetic/' + agent, 'acp']}
                  for agent in ('goose', 'opencode')]
        main = {'backend': 'acp', 'acp_agent': 'goose', 'runtime_source': 'local', 'auth_source': 'existing_login',
                'routes': {}}
        self.c.settings.save(main)
        self.c.session_factory_override = None
        self.c.discovery = SimpleNamespace(scan=lambda refresh=False: {'runtimes': [], 'scanned_at': 0})
        configs, factory = self.recorded()
        with patch('character_agent.harness.acp_agents.find_local', return_value=agents), factory:
            self.assertIsNone(self.c.public()['routes']['memory']['error'])
            self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {})['backend'], 'acp')
            self.c.settings.save({**main, 'acp_agent': 'opencode'})
            self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {})['backend'], 'acp')
        self.assertEqual([c['acp_agent'] for c in configs], ['goose', 'opencode'])
        self.assertEqual([c['native_tools'] for c in configs], [False, False])
        self.assertEqual(self.db.execute('SELECT purpose,outcome FROM semantic_attempts ORDER BY rowid').fetchall(),
                         [('memory_extract', 'succeeded'), ('memory_extract', 'succeeded')])

    def test_background_work_on_pi_without_a_connection_never_starts_pi_and_leaves_no_failed_run(self):
        # The default kernel: Pi with no provider and nothing saved under 「AI 账号」.
        self.c.settings.save({'backend': 'pi', 'runtime_source': 'bundled'})
        self.c.session_factory_override = None
        with patch.object(self.c, '_pi_available', return_value=True), \
                patch.object(self.c, '_session_factory', wraps=self.c._session_factory) as factory:
            for purpose in ('proactive_decide', 'thought', 'memory_extract', 'observation_interpret', 'worklog_fast'):
                with self.subTest(purpose=purpose), self.assertRaisesRegex(ValueError, '^pi_connection_missing$'):
                    self.c.semantic.run(purpose, '返回JSON', {})
            self.assertEqual(self.c.public()['error'], 'pi_connection_missing')
        self.assertEqual(factory.call_count, 0)
        # No spent background attempt and no failed run in 记忆整理 for a kernel that was never asked.
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM semantic_attempts').fetchone()[0], 0)
        self.assertEqual(self.c.list_memory_runs(50), [])


def stats(label, samples):
    print(f'{label}: n={len(samples)}, median={statistics.median(samples):.3f} ms, '
          f'min={min(samples):.3f}, max={max(samples):.3f}')


class RuntimeDiscoveryTests(unittest.TestCase):
    """The first /character/runtime GET does not wait on probes."""
    setUp = semantic_fixture.SemanticTests.setUp
    tearDown = semantic_fixture.SemanticTests.tearDown
    factory = semantic_fixture.SemanticTests.factory

    def test_runtime_get_does_not_wait_for_cold_or_explicit_probes(self):
        cli = self.root/'codex'; cli.write_text('#!/bin/sh\n', encoding='utf-8'); cli.chmod(0o700)
        row = {'backend':'codex', 'runtime_source':'local_cli', 'path':str(cli),
               'entry_supported':True, 'authenticated':True}
        self.c.session_factory_override = None
        self.c.settings.save({'backend':'codex','runtime_source':'local','executable':str(cli)})
        for cold in (True, False):
            with self.subTest(cold=cold):
                service = self.c.discovery = DiscoveryService(candidates=[('codex','local_cli',cli)])
                if not cold:
                    service._cached = {'runtimes':[{**row,'path':str(self.root/'other')}], 'scanned_at':time.time()}
                    service._identities = [None]
                    service._login_at = service._cached['scanned_at']
                release, started, completed = threading.Event(), threading.Event(), threading.Event()
                replies = []
                def inspect(candidate):
                    started.set(); release.wait(5); return row
                handler = SimpleNamespace(server=self.server, path='/character/runtime', auth=lambda token: True,
                                          json=lambda status, body: replies.append((status, body)))
                def request():
                    try: http.route(handler, 'GET', '/character/runtime')
                    finally: completed.set()
                with patch.object(service, '_inspect', side_effect=inspect):
                    request_thread = threading.Thread(target=request)
                    request_thread.start()
                    try:
                        self.assertTrue(started.wait(2))
                        self.assertTrue(completed.wait(0.5), 'GET waited for an external runtime probe')
                        self.assertEqual(replies[-1][0], 200)
                        self.assertFalse(replies[-1][1]['ready'])
                        self.assertIn(replies[-1][1]['error'], ('runtime_discovery_pending','runtime_probe_pending'))
                    finally:
                        release.set(); request_thread.join(5)
                        if service._background: service._background.join(5)
                        deadline = time.monotonic()+5
                        while getattr(service, '_inspecting', ()) and time.monotonic()<deadline: time.sleep(0.01)
                    self.assertTrue(self.c.public()['ready'])

    def test_first_runtime_get_reuses_completed_discovery(self):
        cli = self.root/'codex'; cli.write_text('#!/bin/sh\n', encoding='utf-8'); cli.chmod(0o700)
        row = {'backend':'codex', 'runtime_source':'local_cli', 'path':str(cli),
               'entry_supported':True, 'authenticated':True, 'version':'0.999.0'}
        self.c.session_factory_override = None
        self.c.settings.save({'backend':'codex','runtime_source':'local','executable':str(cli)})
        replies = []
        handler = SimpleNamespace(server=self.server, path='/character/runtime', auth=lambda token: True,
                                  json=lambda status, body: replies.append((status, body)))
        durations = []; profiles = []
        for _ in range(7):
            service = self.c.discovery = DiscoveryService(candidates=[('codex','local_cli',cli)])
            with patch.object(service, '_inspect', return_value=row):
                service.scan()
            with patch('character_agent.harness.discovery._probe', return_value=SimpleNamespace(
                    returncode=0, stdout='codex-cli 0.999.0\n--listen\nChatGPT', stderr='')), \
                 patch.object(service, '_inspect', wraps=service._inspect) as inspected:
                profile = cProfile.Profile()
                start = time.perf_counter(); profile.runcall(http.route, handler, 'GET', '/character/runtime')
                durations.append((time.perf_counter()-start)*1000); profiles.append(profile)
                self.assertEqual(replies[-1][0], 200)
                self.assertTrue(replies[-1][1]['ready'], replies[-1])
                self.assertEqual(replies[-1][1]['selected_runtime']['path'], str(cli))
                probe_calls = inspected.call_count
        stats('first GET /character/runtime (completed discovery, native CLI responses stubbed)', durations)
        output = io.StringIO(); pstats.Stats(profiles[durations.index(statistics.median(durations))], stream=output).sort_stats('cumulative').print_stats(12)
        print(output.getvalue())
        self.assertEqual(probe_calls, 0, 'completed discovery must supply the explicit runtime without probing it again')
        with patch.object(service, '_inspect', return_value=row) as inspect:
            cli.write_text('#!/bin/sh\n# updated binary\n', encoding='utf-8')
            service.inspect_runtime(str(cli), 'codex')
            self.assertEqual(inspect.call_count, 1)
            service.inspect_runtime(str(cli), 'codex', refresh=True)
            self.assertEqual(inspect.call_count, 2)
            service.clock = lambda: time.time()+31
            service.inspect_runtime(str(cli), 'codex')
            self.assertEqual(inspect.call_count, 3)

    def test_plain_runtime_get_lists_the_cached_installed_runtimes(self):
        cli = self.root/'codex'; cli.write_text('#!/bin/sh\n', encoding='utf-8'); cli.chmod(0o700)
        row = {'backend':'codex', 'runtime_source':'local_cli', 'path':str(cli),
               'entry_supported':True, 'authenticated':True}
        replies = []
        handler = SimpleNamespace(server=self.server, path='/character/runtime', auth=lambda token: True,
                                  json=lambda status, body: replies.append((status, body)))
        service = self.c.discovery = DiscoveryService(candidates=[('codex','local_cli',cli)])
        with patch.object(service, '_inspect', return_value=row):
            service.scan()
            http.route(handler, 'GET', '/character/runtime')
        self.assertEqual(replies[-1][0], 200)
        self.assertEqual([r['path'] for r in replies[-1][1]['installed_runtimes']], [str(cli)])


if __name__ == '__main__':
    unittest.main()
