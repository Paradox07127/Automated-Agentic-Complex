"""Runtime settings over HTTP, revoking a folder, and background runs on their own kernel route."""
import datetime
import json
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from support import enable_plugins, model_services, until

from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from character_agent.services.settings import DEFAULTS, RuntimeSettings
from daemon.agentd_server import AgentdServer
import test_character_agent_semantic as semantic_fixture
import test_route_registry
from test_character_agent_runtime import FakeSession

from infra.store import open_store
from personal.memory import Memory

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
        db = open_store(self.root / 'agentd.sqlite')
        self.addCleanup(db.close)
        self.server.memory = Memory(db)
        model_services(self.server, self.root, db)
        self.server.mouth = object()
        self.controller = self.server.character_agent = CharacterAgentController(self.server, self.root)
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.server.server_close)
        self.rows = [self.found('codex', True)]
        self.discovery = self.controller.engine.discovery
        self.controller.engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': self.rows, 'scanned_at': 0},
            check_login=lambda **_: None)
        # Without a bundled pi, the unsaved default auto-selects the logged-in local Codex these tests drive.
        missing = str(self.root / 'no-pi')
        pi = patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(missing, missing))
        pi.start(); self.addCleanup(pi.stop)

    def request(self, method, body=None):
        return test_route_registry.ProactiveRoutesTest.request(self, method, '/character/runtime', body)

    def put(self, change):
        code, reply = self.request('PUT', change)
        self.assertEqual(code, 200, reply)
        return reply

    @staticmethod
    def found(backend, authenticated):
        return {'backend': backend, 'runtime_source': 'local_cli', 'path': '/synthetic/local_cli/' + backend,
                'version': 'test', 'entry_supported': True, 'authenticated': authenticated}

    def real_discovery(self):
        """agentd's own discovery over one fake Codex; returns its probes so far, its clock and its sign-in."""
        cli = self.root / 'codex'; cli.write_text('', encoding='utf-8'); cli.chmod(0o755)
        probes, clock, signed_in = [], [1e9], [True]
        def probe(argv, backend, timeout, env=()):
            probes.append((argv[0], argv[1]))
            return SimpleNamespace(returncode=0 if argv[1] != 'login' or signed_in[0] else 1, stderr='',
                                   stdout={'--version': 'codex-cli 1.0.0', 'app-server': '--listen'}.get(argv[1], 'ChatGPT'))
        for patched in (patch('character_agent.harness.discovery._probe', probe),
                        patch('character_agent.harness.discovery.time', SimpleNamespace(time=lambda: clock[0])),
                        patch('character_agent.harness.discovery.shutil.which', lambda name, path=None: str(cli) if name == 'codex' else None),
                        patch('character_agent.harness.discovery._runnable', lambda path: path.is_file() and self.root in path.parents)):
            patched.start(); self.addCleanup(patched.stop)
        self.controller.engine.discovery = self.discovery
        self.discovery.scan()
        probes.clear()
        return probes, clock, signed_in

    def quiet(self):
        until(self, lambda: self.discovery._background is None)

    def test_only_a_look_at_the_settings_checks_the_sign_in_again(self):
        probes, clock, _ = self.real_discovery()
        for _ in range(10):
            clock[0] += 30
            self.assertTrue(self.controller.engine.public()['routes']['chat']['ready'])
            self.controller.engine.runtime_snapshot()  # what every POST reads after it
            self.quiet()
        self.assertEqual(probes, [])
        for _ in range(3):
            self.request('GET'); self.quiet()
        self.assertEqual([argument for _, argument in probes], ['login'])

    def test_a_message_right_after_signing_in_elsewhere_is_not_refused(self):
        probes, clock, signed_in = self.real_discovery()
        self.server.history = SimpleNamespace(conversations=SimpleNamespace(active='now'))
        self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local'})
        signed_in[0] = False
        clock[0] += 60; self.request('GET'); self.quiet()
        said = lambda: self.server.say('你好', conversation_id='other')[1]['error']  # noqa: E731
        self.assertEqual(said(), 'native_login_required')
        signed_in[0] = True
        self.assertEqual(said(), 'conversation_not_active')

    def test_a_picked_program_is_found_by_one_scan_in_the_background(self):
        probes, _, _ = self.real_discovery()
        picked = self.root / 'picked' / 'codex'; picked.parent.mkdir()
        picked.write_text('', encoding='utf-8'); picked.chmod(0o755)
        self.controller.settings.save({**self.controller.settings.snapshot(), 'backend': 'codex', 'runtime_source': 'local',
                                       'executable': str(picked)})
        with self.discovery._scanning:  # the scan it starts waits
            self.assertEqual(self.request('GET')[1]['error'], 'runtime_discovery_pending')
        self.quiet(); probes.clear()
        found = self.request('GET')[1]
        self.assertEqual((found['error'], found['selected_runtime']['path']), (None, str(picked)))
        self.assertEqual(probes, [])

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

    def test_a_switch_that_names_only_the_engine_is_accepted_from_every_other_one(self):
        engines = {'pi': {'auth_source': 'local_no_auth'}, 'codex': {'auth_source': 'product_login', 'provider': 'openai'},
                   'claude': {'auth_source': 'product_login', 'provider': 'anthropic'},
                   'acp': {'acp_agent': 'deepseek-harness', 'auth_source': 'api_key', 'acp_launcher': 'npx'}}
        picked = {name: {'backend': name, **({'acp_agent': 'deepseek-harness'} if name == 'acp' else {})} for name in engines}
        for was, own in engines.items():
            for name, switch in picked.items():
                if name == was: continue
                with self.subTest(was=was, now=name):
                    self.put({**picked[was], **own, 'model': was + '-model', 'effort': 'high'})
                    now = self.put({**switch, 'model': ''})
                    self.assertEqual([now[key] for key in ('backend', 'auth_source', 'provider', 'effort')], [name, 'existing_login', '', None])
                    self.assertEqual(self.put({'backend': was})['acp_launcher'], now['acp_launcher'], 'the agent keeps how it is launched')
        self.put({**picked['acp'], **engines['acp'], 'model': 'its-own'})
        self.assertEqual([self.put({'acp_agent': 'goose'})[key] for key in ('auth_source', 'model', 'acp_launcher')], ['existing_login', '', 'local'])

    def test_a_reset_puts_plain_settings_back_and_leaves_the_engine_and_the_spending_cap(self):
        self.put({'model': 'chosen-model', 'max_budget_usd': 2.5, 'reply_language': 'ja', 'history_retention': '7d',
                  'pi_tool_approval': False})
        self.server.memory.set_setting('observation_brief_settings', json.dumps({'weekly': False, 'minute': 60, 'daily': False}))
        now = datetime.datetime.fromtimestamp(self.server.clock())
        minute = now.hour * 60 + now.minute
        self.server.set_quiet_hours(True, [[(minute - 60) % 1440, (minute + 60) % 1440]])
        self.server.quiet_tick()
        self.assertTrue(self.server.observation_paused())
        reset = lambda method: test_route_registry.ProactiveRoutesTest.request(self, method, '/settings/reset', None if method == 'GET' else {})  # noqa: E731
        changed = {'rows': ['quiet_hours', 'replyLang', 'piApproval', 'archive', 'brief_weekly', 'briefHour']}
        self.assertEqual(reset('GET'), (200, changed))
        before = self.controller.settings.snapshot()
        self.assertEqual(reset('POST'), (200, {'rows': []}))
        self.assertFalse(self.server.observation_paused())  # the quiet hours that turned it on are off
        self.assertEqual(self.controller.settings.snapshot(),
                         {**before, 'reply_language': 'auto', 'history_retention': 'keep', 'pi_tool_approval': True})
        self.controller.settings.save({**before, 'reply_language': 'en'})
        self.server.character_agent, self.server.state_dir = None, self.root  # AI 对话 is off
        self.assertEqual(reset('POST')[0], 200)
        self.assertEqual(RuntimeSettings(self.root).snapshot()['reply_language'], 'auto')

    def test_revoking_a_folder_takes_back_its_runs_and_deliveries_even_when_its_default_cannot_be_cleared(self):
        inputs = self.root / 'inputs'; inputs.mkdir()
        for fails in (None, 'save', 'cancel'):
            with self.subTest(fails=fails):
                scope = self.controller.workspace.create_scope([str(inputs)], str(self.root / 'outputs'))['scope_id']
                self.controller.settings.save({**self.controller.settings.snapshot(), 'scope_id': scope})
                deliveries = SimpleNamespace(revoke=unittest.mock.Mock())
                with patch.object(self.controller, 'deliveries', deliveries), \
                        patch.object(self.controller, 'cancel', side_effect=OSError('busy') if fails == 'cancel' else None) as cancel, \
                        patch.object(self.controller.settings, 'save', side_effect=OSError('disk full') if fails == 'save' else None):
                    status, _ = test_route_registry.ProactiveRoutesTest.request(
                        self, 'POST', '/agent/scopes/' + scope + '/revoke', {})
                self.assertEqual(status == 200, not fails)
                self.assertTrue(self.controller.workspace.get_scope(scope)['revoked'])
                cancel.assert_called_once_with('scope_revoked', scope_id=scope)
                deliveries.revoke.assert_called_once_with(scope_id=scope)

    def test_mended_at_moves_when_the_engine_turns_ready_or_its_settings_change_not_when_a_run_ends(self):
        mended = lambda: self.request('GET')[1]['mended_at']  # noqa: E731
        self.assertIsNone(mended())
        self.controller.engine._runtime_changed()
        self.assertIsNone(mended())
        self.rows[0] = self.found('codex', False)
        self.assertIsNone(mended())
        self.rows[0] = self.found('codex', True)
        signed_in = mended()
        self.assertIsNotNone(signed_in)
        while time.time() == signed_in: time.sleep(0.001)
        self.put({'model': 'gpt-5.5'})
        self.assertGreater(mended(), signed_in)


class SemanticRouteTests(unittest.TestCase):
    setUp = semantic_fixture.SemanticTests.setUp
    tearDown = semantic_fixture.SemanticTests.tearDown
    factory = semantic_fixture.SemanticTests.factory

    def recorded(self):
        configs = []

        def factory(tools, config, **kwargs):
            configs.append({**config, 'native_tools': kwargs.get('native_tools', True)})
            return FakeSession(lambda *args: iter([{'type': 'result', 'success': True, 'text': '{"ok": true}',
                                                    'model': 'fixture-model'}]))
        return configs, patch.object(self.c.engine, '_session_factory', side_effect=factory)

    def test_semantic_run_on_a_route_that_cannot_run_fails_with_its_error_and_never_runs_the_main_kernel(self):
        self.c.settings.save({'backend': 'codex', 'runtime_source': 'local', 'routes': {'judge': route('claude')}})
        self.c.engine.session_factory_override = None
        rows = [RuntimeRouteTests.found('codex', True)]
        self.c.engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': rows, 'scanned_at': 0})
        configs, factory = self.recorded()
        with factory:
            with self.assertRaisesRegex(ValueError, '^runtime_missing$'):
                self.c.semantic.run('proactive_decide', '返回JSON', {})
            rows.append(RuntimeRouteTests.found('claude', False))
            with self.assertRaisesRegex(ValueError, '^native_login_required$'):
                self.c.semantic.run('thought', '返回JSON', {})
            self.assertEqual(self.c.engine.public()['routes']['judge']['error'], 'native_login_required')
            self.assertEqual(configs, [])
            self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})['backend'], 'codex')
        self.assertEqual([c['backend'] for c in configs], ['codex'])
        self.assertEqual(self.db.execute('SELECT purpose,outcome FROM semantic_attempts ORDER BY rowid').fetchall(),
                         [('memory_extract', 'succeeded')])

    def test_background_work_keeps_off_an_acp_agent_whose_own_tools_stay_on(self):
        agents = [{'id': agent, 'name': agent, 'source': 'local', 'command': ['/synthetic/' + agent, 'acp']}
                  for agent in ('goose', 'opencode', 'deepseek-harness')]
        main = {'backend': 'acp', 'acp_agent': 'goose', 'runtime_source': 'local', 'auth_source': 'existing_login',
                'routes': {}}
        self.c.settings.save(main)
        self.c.engine.session_factory_override = None
        self.c.engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        configs, factory = self.recorded()
        unlockable = 'acp_agent_unlockable'
        open_to_all = ('chat', 'computer')
        connection = patch.object(self.c.engine, 'route_error', side_effect=lambda config: 'pi_connection_missing')
        with patch('character_agent.harness.acp_agents.find_local', return_value=agents), \
                patch.object(self.c.engine, '_acp_error', return_value=None), factory:
            with connection:
                self.assertEqual({p: r['error'] for p, r in self.c.engine.public()['routes'].items()},
                                 {p: None if p in open_to_all else unlockable for p in
                                  ('chat', 'background', 'judge', 'understand', 'memory', 'computer')})
                with self.assertRaisesRegex(ValueError, unlockable):
                    self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})
            with patch.object(self.c.engine, 'route_error', return_value=None):  # the built-in Pi has a connection
                self.assertEqual({p: r['backend'] for p, r in self.c.engine.public()['routes'].items() if r['ready']},
                                 {p: 'acp' if p in open_to_all else 'pi' for p in
                                  ('chat', 'background', 'judge', 'understand', 'memory', 'computer')})
                self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})['backend'], 'pi')
                # Picked for the purpose itself, it is refused and nothing else takes over.
                self.c.settings.save({**main, 'routes': {'memory': route('acp', acp_agent='goose')}})
                with self.assertRaisesRegex(ValueError, unlockable):
                    self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})
                for agent in ('opencode', 'deepseek-harness'):
                    self.c.settings.save({**main, 'acp_agent': agent})
                    self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})['backend'], 'acp')
        self.assertEqual([(c['backend'], c['acp_agent']) for c in configs][1:], [('acp', 'opencode'), ('acp', 'deepseek-harness')])
        self.assertEqual({c['native_tools'] for c in configs}, {False})
