"""Runtime settings over HTTP, revoking a folder, and background runs on their own kernel route."""
from concurrent.futures import ThreadPoolExecutor
import datetime
import json
from pathlib import Path
import subprocess
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from support import enable_plugins, fetch, give_stores, model_services, until

from brain.egress import EgressPolicy
from character_agent.harness.transport import HarnessError
from character_agent.integration import CharacterAgentController
from character_agent.services.settings import DEFAULTS, RuntimeSettings, engine_on
from daemon.agentd_server import AgentdServer
from daemon.line import Message
import test_character_agent_semantic as semantic_fixture
from test_character_agent_runtime import FakeSession


PORT = 48810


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
        db = give_stores(self, self.server, self.root)
        model_services(self.server, self.root, db)
        self.server.mouth = object()
        self.controller = self.server.character_agent = CharacterAgentController(self.server, self.root)
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.server.server_close)
        self.rows = [self.found('codex', True)]
        self.discovery = self.controller.engine.discovery
        self.controller.engine.discovery = SimpleNamespace(scan=lambda **_: {'runtimes': self.rows, 'scanned_at': 0},
            check_login=lambda **_: None)
        # Without a bundled pi, the unsaved default auto-selects the logged-in local Codex these tests drive.
        missing = str(self.root / 'no-pi')
        pi = patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(missing, missing))
        pi.start(); self.addCleanup(pi.stop)
        # An agent installed on this computer would be started to ask who is signed in.
        agents = patch('character_agent.harness.acp_agents.find_local', return_value=[])
        agents.start(); self.addCleanup(agents.stop)

    def request(self, method, body=None):
        return fetch(self.server, method, '/character/runtime', body)

    def put(self, change):
        code, reply = self.request('PUT', change)
        self.assertEqual(code, 200, reply)
        return reply

    @staticmethod
    def found(backend, authenticated):
        return {'backend': backend, 'runtime_source': 'local_cli', 'path': '/synthetic/local_cli/' + backend,
                'version': 'test', 'entry_supported': True, 'authenticated': authenticated,
                'auth_method': 'chatgpt' if authenticated else 'none'}

    def real_discovery(self):
        """agentd's own discovery over one fake Codex; returns its probes so far, its clock and its sign-in."""
        cli = self.root / 'codex'; cli.write_text('', encoding='utf-8'); cli.chmod(0o755)
        probes, clock, signed_in = [], [1e9], [True]
        def probe(argv, backend, timeout, env=()):
            probes.append((argv[0], argv[1]))
            if argv[1] == 'login' and signed_in[0] is None:
                raise subprocess.TimeoutExpired(argv, timeout)
            return SimpleNamespace(returncode=0 if argv[1] != 'login' or signed_in[0] else 1, stderr='',
                                   stdout={'--version': 'codex-cli 1.0.0', 'app-server': '--listen'}.get(argv[1], 'ChatGPT'))
        for patched in (patch('character_agent.harness.discovery._probe', probe),
                        patch('character_agent.harness.discovery.time', SimpleNamespace(time=lambda: clock[0], monotonic=time.monotonic)),
                        patch('character_agent.harness.discovery.shutil.which', lambda name, path=None: str(cli) if name == 'codex' else None),
                        patch('character_agent.harness.discovery._runnable', lambda path: path.is_file() and self.root in path.parents)):
            patched.start(); self.addCleanup(patched.stop)
        self.controller.engine.discovery = self.discovery
        self.discovery.scan()
        probes.clear()
        return probes, clock, signed_in

    def quiet(self):
        until(self, lambda: self.discovery._background is None)

    def test_the_first_message_uses_the_signed_in_codex_while_other_probes_run(self):
        engine = self.controller.engine
        engine.discovery = self.discovery
        checking, release = threading.Event(), threading.Event()
        candidates = []
        for name in ('codex', 'claude'):
            path = self.root / name
            path.touch()
            path.chmod(0o755)
            candidates.append((name, 'local_cli', path))

        def inspect(candidate):
            backend, _, path = candidate
            if backend == 'claude':
                checking.set()
                release.wait()
            return {**self.found(backend, True), 'path': str(path)}

        with patch.object(self.discovery, '_local_candidates', return_value=candidates), \
                patch.object(self.discovery, '_inspect', inspect), ThreadPoolExecutor() as pool:
            self.discovery.warm()
            try:
                self.assertTrue(checking.wait(5))
                self.assertEqual(pool.submit(engine.route).result(timeout=2), {'backend': 'codex', 'ready': True, 'error': None})
            finally:
                release.set()
                self.quiet()
            self.assertEqual([r['backend'] for r in engine.installed_runtimes()], ['codex', 'claude'])

    def test_automatic_codex_follows_the_subscription_install(self):
        engine = self.controller.engine
        engine.logins.signed_in = lambda *_: False
        plan = self.rows[0]
        self.rows.insert(0, {**plan, 'path': str(self.root / 'metered'), 'auth_method': 'api_key'})
        with self.subTest('two installs'):
            self.assertTrue(engine.route()['ready'])
            self.assertEqual(Path(engine.program('codex')), Path(plan['path']))
        with self.subTest('subscription gone'):
            plan['auth_method'] = 'api_key'
            engine._runtime_changed()  # as discovery reports it
            self.assertFalse(engine.route()['ready'])
            self.assertEqual(engine.config()['backend'], 'pi')

    def test_an_acp_agent_that_did_not_answer_is_asked_again_on_a_turn(self):
        engine = self.controller.engine
        self.controller.settings.save({'backend': 'acp', 'acp_agent': 'goose', 'runtime_source': 'local'})
        agent = {'id': 'goose', 'command': ['goose', 'acp'], 'env': {}}
        ready = {'ok': True, 'agent_info': {}, 'auth_methods': [], 'error': None}
        failed = {**ready, 'ok': False, 'error': 'acp_request_timeout'}
        with patch('character_agent.harness.acp_agents.find_local', return_value=[agent]), \
                patch('character_agent.harness.acp_agents.probe', side_effect=[failed, ready]):
            self.assertTrue(engine.route()['ready'])
            engine.acp_agents(refresh=True)
            self.assertEqual(engine.public(wait=False)['error'], 'acp_agent_unavailable')
            self.assertTrue(engine.route()['ready'])
            self.assertTrue(engine.acp_agents()['agents'][0]['probe']['ok'])

    def test_refreshing_acp_agents_clears_a_remembered_sign_out(self):
        engine = self.controller.engine
        self.controller.settings.save({'backend': 'acp', 'acp_agent': 'goose', 'runtime_source': 'local'})
        agent = {'id': 'goose', 'command': ['goose', 'acp'], 'env': {}}
        probed = {'ok': True, 'agent_info': {}, 'auth_methods': [{'id': 'login'}], 'error': None}
        with patch('character_agent.harness.acp_agents.find_local', return_value=[agent]), \
                patch('character_agent.harness.acp_agents.probe', return_value=probed):
            engine._acp_logins['goose'] = False
            self.assertEqual(engine.public(wait=False)['error'], 'acp_auth_required')
            engine.acp_agents(refresh=True)
            self.assertIsNone(engine.public(wait=False)['error'])
            self.assertTrue(engine.route()['ready'])

    def test_quitting_does_not_wait_for_local_engines_to_answer(self):
        from daemon.start_agent import warm_chat
        checking, release = threading.Event(), threading.Event()

        def scan(**_):
            checking.set()
            release.wait()
            return {'runtimes': [], 'scanned_at': 0}

        self.controller.engine.discovery.scan = scan
        self.server.set_avatar(True, None)
        with ThreadPoolExecutor() as pool:
            warming = warm_chat(self.controller)
            try:
                self.assertTrue(checking.wait(5))
                pool.submit(self.controller.close).result(timeout=2)
            finally:
                release.set()
                warming.join()

    def test_an_engine_that_cannot_be_warmed_answers_with_its_code(self):
        def failed():
            raise HarnessError('protocol_mismatch', 'The engine speaks another protocol')
        with patch.object(self.controller.engine, 'route', lambda: {'ready': True}), patch.object(self.controller, 'prewarm', failed):
            self.assertEqual(fetch(self.server, 'POST', '/chat/prewarm', {}), (503, {'error': 'protocol_mismatch'}))

    def test_an_engine_is_warmed_unasked_only_while_she_shows(self):
        from daemon.start_agent import warm_chat
        warmed = []
        with patch.object(self.controller, 'prewarm', lambda: warmed.append(1)):
            starting = warm_chat(self.controller)
            starting.join(0.1)  # what the shell shows is not known yet
            self.server.set_avatar(False, 'user')
            starting.join()
            self.controller.on_configured().join()
            self.assertEqual(warmed, [])
            self.server.set_avatar(True, None)
            self.controller.on_configured().join()
            self.assertEqual(warmed, [1])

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

    def test_the_picked_engine_can_work_while_another_install_is_still_starting(self):
        self.real_discovery()
        picked = self.root / 'picked'
        picked.touch()
        picked.chmod(0o755)
        self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local', 'executable': str(picked)})
        checking, release = threading.Event(), threading.Event()
        inspect = self.discovery._inspect

        def probe(candidate):
            if candidate[-1].name == 'codex':
                checking.set()
                release.wait()
            return inspect(candidate)

        with patch.object(self.discovery, '_inspect', probe), \
                patch('character_agent.harness.acp_agents.search_path', lambda: release.wait() and ''), ThreadPoolExecutor() as pool:
            self.discovery.warm()
            try:
                self.assertTrue(checking.wait(5))
                engine = self.controller.engine
                self.assertTrue(pool.submit(engine.route, background=True).result(timeout=2)['ready'])
                self.assertEqual(pool.submit(engine.program, 'codex').result(timeout=2), str(picked))
                self.controller.settings.save({'backend': 'claude', 'runtime_source': 'local',
                                               'background': {**engine_on([], 'codex', None), 'executable': str(picked)}})
                self.assertTrue(pool.submit(engine.route, background=True).result(timeout=2)['ready'])
                later = self.root / 'another'
                later.touch()
                later.chmod(0o755)
                self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local', 'executable': str(later)})
                self.assertEqual(pool.submit(engine.program, 'codex').result(timeout=2), str(later))
            finally:
                release.set()
                self.quiet()

    def test_a_message_right_after_signing_in_elsewhere_is_not_refused(self):
        probes, clock, signed_in = self.real_discovery()
        self.server.history = SimpleNamespace(conversations=SimpleNamespace(active='now', pilot_of=lambda _: None))
        self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local'})
        signed_in[0] = False
        clock[0] += 60; self.request('GET'); self.quiet()
        said = lambda: self.server.say(Message('你好', conversation_id='other'))[1]['error']  # noqa: E731
        self.assertEqual(said(), 'native_login_required')
        signed_in[0] = True
        self.assertEqual(said(), 'conversation_not_active')

    def test_a_picked_program_is_found_by_one_scan_in_the_background(self):
        probes, _, _ = self.real_discovery()
        codex = {'backend': 'codex', 'runtime_source': 'local'}
        for where in ('main', 'background'):
            with self.subTest(where=where):
                picked = self.root / where / 'codex'; picked.parent.mkdir()
                picked.write_text('', encoding='utf-8'); picked.chmod(0o755)
                own = {**engine_on([], 'codex', None), 'executable': str(picked)}
                self.controller.settings.save({**codex, **own} if where == 'main' else {**codex, 'background': own})
                with self.discovery._scanning:  # the scan it starts waits
                    self.assertEqual(self.request('GET')[1]['routes']['chat' if where == 'main' else where]['error'], 'runtime_discovery_pending')
                self.quiet(); probes.clear()
                self.assertIsNone(self.request('GET')[1]['routes']['chat' if where == 'main' else where]['error'])
                self.assertEqual(probes, [])

    def test_partial_runtime_put_preserves_every_omitted_effective_setting(self):
        for setup in (None, {'model': '/models/My Models/' + 'q' * 128, 'executable': '/synthetic/local_cli/codex',
                             'interactive_tools': False, 'max_budget_usd': 2.5,
                             'workspace_dir': '/synthetic/workspace'}):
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
                expected = {**{key: before[key] for key in DEFAULTS}, **changes}
                self.assertEqual({key: updated[key] for key in expected}, expected)
                self.assertEqual({key: after[key] for key in expected}, expected)
                self.assertEqual(RuntimeSettings(self.root, lambda *_: None).kept(), expected)

    def test_a_language_web_access_and_retention_saved_in_config_json_are_followed_without_a_restart(self):
        config = self.root / 'config.json'
        self.server.privacy_config = str(config)
        said = lambda: (self.server.reply_language_fixed(), self.controller.engine.public()['web']['search_via'], self.server.history_retention())  # noqa: E731
        for saved, expected in (({'reply_language': 'ja', 'web_access': 'off', 'history_retention': '7d'}, ('ja', None, 7 * 86400)),
                                ({}, (None, 'kernel', None))):
            with self.subTest(saved):
                config.write_text(json.dumps(saved), encoding='utf-8')
                self.assertEqual(fetch(self.server, 'POST', '/settings/changed', {'ui_language': 'zh-Hans'}), (200, {'ok': True}))
                self.assertEqual(said(), expected)

    def test_a_switch_that_names_only_the_engine_is_accepted_from_every_other_one(self):
        engines = {'pi': {'auth_source': 'local_no_auth'}, 'codex': {'auth_source': 'product_login', 'provider': 'openai'},
                   'claude': {'auth_source': 'product_login', 'provider': 'anthropic'},
                   'acp': {'acp_agent': 'deepseek-harness', 'auth_source': 'api_key'}}
        picked = {name: {'backend': name, **({'acp_agent': 'deepseek-harness'} if name == 'acp' else {})} for name in engines}
        for was, own in engines.items():
            for name, switch in picked.items():
                if name == was: continue
                with self.subTest(was=was, now=name):
                    self.put({**picked[was], **own, 'model': was + '-model', 'effort': 'high'})
                    now = self.put({**switch, 'model': ''})
                    self.assertEqual([now[key] for key in ('backend', 'auth_source', 'provider', 'effort')], [name, 'existing_login', '', None])
                    self.put({'backend': was})
        self.put({**picked['acp'], **engines['acp'], 'model': 'its-own'})
        switched = self.put({'acp_agent': 'goose'})
        self.assertEqual((switched['auth_source'], switched['model']), ('existing_login', ''))
        self.put({'model': 'goose-model'})
        self.put({'backend': 'pi'})
        self.assertEqual(self.put({'backend': 'acp', 'acp_agent': 'goose'})['model'], 'goose-model')
        self.put({'backend': 'pi'})
        self.assertEqual(self.put(picked['acp'])['model'], '', "another agent must not inherit Goose's model")

    def test_the_page_hears_when_the_engine_does_not_run_in_the_chosen_mode(self):
        engine, chosen = self.controller.engine, self.controller.engine.config()
        self.assertEqual((chosen['approval_mode'], self.controller.engine.public()['approval_applied']), ('auto', None))
        for backend, mode, applied in (('another', 'ask', None), (chosen['backend'], 'auto', None), (chosen['backend'], 'ask', 'ask')):
            with self.subTest(backend=backend, mode=mode):
                engine._approval_runs_in(backend, chosen['approval_mode'], mode)
                self.assertEqual(engine.public()['approval_applied'], applied)
        self.assertIsNone(self.put({'approval_mode': 'all'})['approval_applied'])

    def test_a_reset_puts_plain_settings_back_and_leaves_the_engine_and_the_spending_cap(self):
        self.put({'model': 'chosen-model', 'max_budget_usd': 2.5, 'approval_mode': 'all'})
        self.server.memory.set_setting('observation_brief_settings', json.dumps({'weekly': False, 'minute': 60, 'daily': False}))
        now = datetime.datetime.fromtimestamp(self.server.clock())
        minute = now.hour * 60 + now.minute
        self.server.set_quiet_hours(True, [[(minute - 60) % 1440, (minute + 60) % 1440]])
        self.server.quiet_tick()
        self.assertTrue(self.server.observation_paused())
        reset = lambda method: fetch(self.server, method, '/settings/reset', None if method == 'GET' else {})  # noqa: E731
        changed = {'rows': ['quiet_hours', 'approvalMode', 'brief_weekly', 'briefHour']}
        self.assertEqual(reset('GET'), (200, changed))
        before = self.controller.settings.snapshot()
        self.assertEqual(reset('POST'), (200, {'rows': []}))
        self.assertFalse(self.server.observation_paused())  # the quiet hours that turned it on are off
        self.assertEqual(self.controller.settings.snapshot(),
                         {**before, 'approval_mode': 'auto'})

    def test_revoking_a_folder_takes_back_its_runs_and_their_results_even_when_its_default_cannot_be_cleared(self):
        inputs = self.root / 'inputs'; inputs.mkdir()
        for fails in (None, 'save', 'cancel'):
            with self.subTest(fails=fails):
                scope = self.controller.workspace.create_scope([str(inputs)], str(self.root / 'outputs'))['scope_id']
                self.controller.settings.save({**self.controller.settings.kept(), 'scope_id': scope})
                with patch('character_agent.routes.http.revoke_deliveries') as revoked, \
                        patch.object(self.controller, 'cancel', side_effect=OSError('busy') if fails == 'cancel' else None) as cancel, \
                        patch.object(self.controller.settings, 'save', side_effect=OSError('disk full') if fails == 'save' else None):
                    status, _ = fetch(self.server, 'POST', '/agent/scopes/' + scope + '/revoke', {})
                self.assertEqual(status == 200, not fails)
                self.assertTrue(self.controller.workspace.get_scope(scope)['revoked'])
                cancel.assert_called_once_with('scope_revoked', scope_id=scope)
                revoked.assert_called_once_with(self.server.memory, scope_id=scope)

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


    def test_a_signed_out_way_to_an_account_gives_way_to_a_signed_in_one_and_says_so_but_never_to_an_api_key(self):
        self.put({'backend': 'codex'})
        apps = {}
        engine, models = self.controller.engine, self.server.models
        engine.logins.signed_in = lambda backend, *_: apps.get(backend, False)
        ran = lambda: (engine.config()['backend'], engine.config()['auth_source'])  # noqa: E731
        using = lambda: self.request('GET')[1]['routes']['chat']['using']  # noqa: E731
        self.assertEqual((ran(), using()), (('codex', 'existing_login'), None))
        self.rows[0] = self.found('codex', False)
        self.assertEqual((using(), self.request('GET')[1]['error']), (None, 'native_login_required'))
        apps['codex'] = True
        self.assertEqual((ran(), using()['auth_source'], self.request('GET')[1]['auth_source']),
                         (('codex', 'product_login'), 'product_login', 'existing_login'))
        # Pi's ChatGPT connection signed out: Codex's own sign-in runs, unless it is an API key billed by use.
        apps.clear()
        self.put({'backend': 'pi'})
        self.assertEqual(models.snapshot()['provider'], 'chatgpt')
        self.assertEqual(ran()[0], 'pi')
        self.rows[0] = self.found('codex', True)
        self.assertEqual(ran(), ('codex', 'existing_login'))
        for method in ('api_key', 'api_key_helper', 'third_party', 'oauth_token', 'access_token', 'own_provider', 'unknown'):
            self.rows[0] = {**self.rows[0], 'auth_method': method}
            self.assertEqual(ran()[0], 'pi', method)
        # Another service is another account.
        self.rows[0] = {**self.rows[0], 'auth_method': 'chatgpt'}
        models.save({'provider': 'deepseek'})
        self.assertEqual(ran()[0], 'pi')

    def test_a_sign_in_check_without_an_answer_leaves_her_on_the_account_she_is_on(self):
        probes, clock, signed_in = self.real_discovery()
        self.put({'backend': 'codex'})
        engine = self.controller.engine
        engine.logins.signed_in = lambda *_: True
        for answer, auth in ((True, 'existing_login'), (False, 'product_login')):
            signed_in[0] = answer
            engine.check_login(wait=True)
            self.assertEqual(engine.config()['auth_source'], auth)
            signed_in[0] = None
            for check in (lambda: engine.check_login(wait=True), lambda: self.discovery.scan(refresh=True)):
                check()
                self.assertEqual(engine.config()['auth_source'], auth)
        # Never answered since this program was found.
        self.discovery._cached = None
        self.assertEqual(engine.config(wait=True)['auth_source'], 'existing_login')
        self.assertEqual(engine.public()['error'], 'product_login_checking')

    def test_another_background_model_keeps_the_account_and_another_engine_starts_on_its_own(self):
        own = {**engine_on([], 'codex', None), 'auth_source': 'product_login', 'executable': '/synthetic/local_cli/codex'}
        self.controller.settings.save({'backend': 'claude', 'runtime_source': 'local', 'background': own})
        pick = lambda backend, model: self.put({'background': {'backend': backend, 'acp_agent': None, 'model': model}})['background']  # noqa: E731
        self.assertEqual(pick('codex', 'mini'), {**own, 'model': 'mini'})
        self.assertEqual(pick('pi', ''), engine_on([], 'pi', None))
        self.controller.settings.save({**own, 'model': 'big'})
        self.assertEqual(pick('codex', ''), {**own, 'model': ''}, "the account she answers with, not the terminal's")

    def test_the_background_work_follows_the_main_engine_to_another_account_while_it_shares_one(self):
        self.put({'backend': 'codex', 'auth_source': 'api_key'})
        self.put({'background': {'backend': 'codex', 'acp_agent': None, 'model': 'mini'}})
        background = self.put({'auth_source': 'existing_login'})['background']
        self.assertEqual((background['auth_source'], background['model']), ('existing_login', 'mini'))
        self.controller.settings.save({**self.controller.settings.kept(), 'background': {**background, 'auth_source': 'product_login'}})
        self.assertEqual(self.put({'auth_source': 'api_key'})['background']['auth_source'], 'product_login', 'an account of its own stays')
        self.put({'background': {'backend': 'claude', 'acp_agent': None, 'model': ''}})
        self.put({'background': {'backend': 'codex', 'acp_agent': None, 'model': 'mini'}})
        self.assertIsNone(self.put({'background': None})['background'])

    def test_going_back_to_the_engine_of_the_background_work_takes_its_account(self):
        self.put({'backend': 'claude', 'auth_source': 'api_key'})
        self.put({'background': {'backend': 'claude', 'acp_agent': None, 'model': ''}})
        self.assertEqual(self.put({'backend': 'codex'})['auth_source'], 'existing_login')
        self.assertEqual(self.put({'backend': 'claude'})['auth_source'], 'api_key')

    def test_a_sign_in_finished_late_does_not_replace_the_key_picked_meanwhile(self):
        for picked, kept in (('existing_login', 'product_login'), ('api_key', 'api_key')):
            with self.subTest(picked):
                self.put({'backend': 'claude', 'auth_source': picked})
                self.controller.engine._logged_in('claude')
                self.assertEqual(self.controller.settings.snapshot()['auth_source'], kept)

    def test_the_background_engine_tells_its_own_way_and_a_keyless_model_on_the_local_network_runs_it(self):
        self.put({'backend': 'codex', 'background': {'backend': 'claude', 'acp_agent': None, 'model': ''}})
        self.controller.engine.logins.signed_in = lambda backend, *_: backend == 'claude'
        self.rows.append(self.found('claude', False))
        route = lambda: self.request('GET')[1]['routes']  # noqa: E731
        self.assertEqual((route()['chat']['using'], route()['background']['using']['auth_source']), (None, 'product_login'))
        self.assertEqual({where: r['local'] for where, r in route().items()}, {'chat': False, 'background': False})
        self.server.models.llm_url = 'http://127.0.0.1:11434/v1'
        self.server.models.save({'provider': 'compatible', 'model': 'qwen'})
        self.put({'background': {'backend': 'pi', 'acp_agent': None, 'model': ''}})
        with patch.object(self.controller.engine, '_pi_available', return_value=True):
            self.assertEqual(route()['background'], {'backend': 'pi', 'ready': True, 'error': None, 'local': True, 'using': None})
            self.server.models.llm_url = 'http://10.0.0.5:11434/v1'
            self.assertEqual((route()['background']['error'], route()['background']['local']), (None, False))
            self.server.models.llm_url = 'https://gateway.example/v1'
            self.assertEqual((route()['background']['error'], route()['background']['local']), ('pi_connection_missing', False))

    def test_the_apps_own_sign_in_is_chosen_only_once_it_came_through(self):
        self.put({'backend': 'codex'})
        logins, hold = self.controller.engine.logins, threading.Event()
        logins.signed_in = lambda *_: False
        def start(outcome):
            with patch.object(logins, '_codex', outcome):
                code, reply = fetch(self.server, 'POST', '/character/login/start', {})
                self.assertEqual(code, 200, reply)
                if outcome is not hold_on: logins_done()
        def hold_on(_): hold.wait(5)
        logins_done = lambda: until(self, lambda: not any(t.name == 'kernel-login' for t in threading.enumerate()))  # noqa: E731
        start(hold_on)
        self.controller.engine.login('cancel', {})
        hold.set(); logins_done()
        self.assertEqual(self.controller.settings.snapshot()['auth_source'], 'existing_login')
        with patch.object(self.controller.settings, 'save', side_effect=OSError('disk full')):
            start(lambda _: None)
        self.assertEqual((self.controller.settings.snapshot()['auth_source'], logins.public()['error']), ('existing_login', 'login_not_saved'))
        start(lambda _: None)
        self.assertEqual((self.controller.settings.snapshot()['auth_source'], logins.public()['error']), ('product_login', None))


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

    def test_background_work_whose_engine_cannot_run_fails_with_its_error_and_never_runs_the_main_one(self):
        self.c.settings.save({'backend': 'codex', 'runtime_source': 'local',
                              'background': engine_on([], 'claude', None)})
        self.c.engine.logins.signed_in = lambda *_: False
        self.c.engine.session_factory_override = None
        rows = [RuntimeRouteTests.found('codex', True)]
        self.c.engine.discovery = SimpleNamespace(scan=lambda **_: {'runtimes': rows, 'scanned_at': 0})
        configs, factory = self.recorded()
        with factory:
            with self.assertRaisesRegex(ValueError, '^runtime_missing$'):
                self.c.semantic.run('worklog_deep', '返回JSON', {})
            rows.append(RuntimeRouteTests.found('claude', False))
            with self.assertRaisesRegex(ValueError, '^native_login_required$'):
                self.c.semantic.run('thought', '返回JSON', {})
            self.assertEqual(self.c.engine.public()['routes']['background']['error'], 'native_login_required')
            self.assertEqual(configs, [])
            self.c.settings.save({**self.c.settings.kept(), 'background': None})
            self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})['backend'], 'codex')
        self.assertEqual([c['backend'] for c in configs], ['codex'])
        self.assertEqual([(run['purpose'], run['state']) for run in self.c.store.list()], [('memory_extract', 'completed')])

    def test_a_picked_acp_agent_that_is_gone_stays_picked_and_is_told_as_missing(self):
        self.c.settings.save({'backend': 'acp', 'acp_agent': 'goose', 'runtime_source': 'local', 'auth_source': 'existing_login'})
        self.c.engine.session_factory_override = None
        self.c.engine.discovery = SimpleNamespace(scan=lambda **_: {'runtimes': [], 'scanned_at': 0})
        agent = lambda ident: {'id': ident, 'name': ident, 'command': ['/synthetic/' + ident], 'env': {}}  # noqa: E731
        probed = {'ok': True, 'agent_info': {'version': '2.0'}, 'auth_methods': [], 'capabilities': None, 'error': None}
        for here, available in (([], False), (['opencode'], True)):
            with self.subTest(here=here), patch('character_agent.harness.acp_agents.find_local', return_value=[agent(ident) for ident in here]), \
                    patch('character_agent.harness.acp_agents.probe', return_value=probed):
                now = self.c.engine.public()
                self.assertEqual((now['backend'], now['acp_agent'], now['error']), ('acp', 'goose', 'acp_agent_missing'))
                self.assertEqual([row['available'] for row in now['available_backends'] if row['id'] == 'acp'], [available])
                rows = self.c.engine.acp_agents(refresh=True)['agents']
                self.assertEqual([(row['id'], row['found'], row['version']) for row in rows],
                                 [*((ident, True, '2.0') for ident in here), ('goose', False, None)])
        with patch('character_agent.harness.acp_agents.find_local', return_value=[agent('goose')]):
            self.assertNotEqual(self.c.engine.public()['error'], 'acp_agent_missing', 'installed again, it works as before')
            self.c.settings.save({**self.c.settings.kept(), 'backend': 'pi', 'runtime_source': 'bundled'})
        with patch('character_agent.harness.acp_agents.find_local', return_value=[]):
            self.assertEqual(self.c.engine.acp_agents()['agents'], [], 'one no engine runs is not told of')

    def test_background_work_keeps_off_an_acp_agent_whose_own_tools_stay_on(self):
        agents = [{'id': agent, 'name': agent, 'command': ['/synthetic/' + agent, 'acp'], 'env': {}}
                  for agent in ('goose', 'opencode', 'deepseek-harness')]
        main = {'backend': 'acp', 'acp_agent': 'goose', 'runtime_source': 'local', 'auth_source': 'existing_login'}
        self.c.settings.save(main)
        self.c.engine.session_factory_override = None
        self.c.engine.discovery = SimpleNamespace(scan=lambda **_: {'runtimes': [], 'scanned_at': 0})
        configs, factory = self.recorded()
        unlockable = 'acp_agent_unlockable'
        routes = lambda: self.c.engine.public()['routes']  # noqa: E731
        with patch('character_agent.harness.acp_agents.find_local', return_value=agents), \
                patch.object(self.c.engine, '_acp_error', return_value=None), factory:
            with patch.object(self.c.engine, 'route_error', return_value='pi_connection_missing'):
                self.assertEqual({p: r['error'] for p, r in routes().items()}, {'chat': None, 'background': unlockable})
                with self.assertRaisesRegex(ValueError, unlockable):
                    self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})
            with patch.object(self.c.engine, 'route_error', return_value=None):  # the built-in Pi has a connection
                self.assertEqual({p: (r['backend'], r['ready']) for p, r in routes().items()}, {'chat': ('acp', True), 'background': ('pi', True)})
                self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})['backend'], 'pi')
                # Picked for the background itself, it is refused and nothing else takes over.
                self.c.settings.save({**main, 'background': engine_on([], 'acp', 'goose')})
                self.assertEqual(routes()['background']['error'], unlockable)
                with self.assertRaisesRegex(ValueError, unlockable):
                    self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})
                for agent in ('opencode', 'deepseek-harness'):
                    self.c.settings.save({**main, 'acp_agent': agent})
                    self.assertEqual(self.c.semantic.run('memory_extract', '返回JSON', {'sources': []})['backend'], 'acp')
        self.assertEqual([(c['backend'], c['acp_agent']) for c in configs][1:], [('acp', 'opencode'), ('acp', 'deepseek-harness')])
        self.assertEqual({c['native_tools'] for c in configs}, {False})
