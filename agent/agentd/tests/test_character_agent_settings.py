"""Runtime choice and credential-source tests; never inspect real account state."""
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import runpy
import shlex
import sys
import tempfile
import unittest
from unittest.mock import patch

from support import assert_private
from character_agent.harness.acp_runner import nearest_effort
from character_agent.harness.model_list import row
from character_agent.services.settings import ENGINE, RuntimeSettings, engine_defaults
from daemon.lifecycle import reset_local_data
from fsutil import atomic_write_text
from infra.secrets import ModelError
from infra.urls import is_loopback
from test_pi_connection import PiConnectionCase


unknown = lambda *_: None  # noqa: E731


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)
        self.settings = RuntimeSettings(self.root, unknown)

    def tearDown(self): self.tmp.cleanup()

    def test_supported_backend_choice_persists(self):
        for values in ({'backend': 'pi'}, {'backend': 'codex', 'runtime_source': 'local'}):
            saved = self.settings.save({**values, 'model': 'some-model'})
            self.assertEqual(RuntimeSettings(self.root, unknown).snapshot(), saved)
        assert_private(self, self.settings.path)

    def test_a_save_over_a_config_past_reading_keeps_it_aside_and_one_that_cannot_be_opened_is_not_written_over(self):
        path = self.settings.path
        for n, text in enumerate(('{corrupt', '[]'), 1):
            with self.subTest(text=text):
                atomic_write_text(path, text)
                loaded = RuntimeSettings(self.root, unknown)
                self.assertEqual(loaded.error, 'runtime_settings_unreadable')
                saved = loaded.save({'model': 'some-model'})
                aside = path.with_name('character-runtime.json.unreadable' + ('' if n == 1 else f'-{n}'))
                self.assertEqual(aside.read_text(encoding='utf-8'), text)
                assert_private(self, aside)
                reread = RuntimeSettings(self.root, unknown)
                self.assertEqual((reread.error, reread.snapshot()), (None, saved))
        atomic_write_text(path, '{"model": "kept"}')
        with patch('character_agent.services.settings.read_json', side_effect=ModelError('credential_permissions')):
            loaded = RuntimeSettings(self.root, unknown)
            with self.assertRaisesRegex(ValueError, 'runtime_settings_unreadable'):
                loaded.save({'model': 'other'})
        self.assertEqual(path.read_text(encoding='utf-8'), '{"model": "kept"}')
        self.assertEqual(len(list(self.root.glob('character-runtime.json.unreadable*'))), 2)
        # Opened again, a save built on the defaults is still refused once and the file's settings take their place.
        with self.assertRaisesRegex(ValueError, 'runtime_settings_unreadable'):
            loaded.save({'model': 'other'})
        self.assertEqual((loaded.error, loaded.snapshot()['model']), (None, 'kept'))
        self.assertEqual(path.read_text(encoding='utf-8'), '{"model": "kept"}')


def on(backend, model=None, effort=None, agent=None):
    return {'backend': backend, 'acp_agent': agent, 'model': model, 'effort': effort}


def old_route(config, purpose):
    """The engine a purpose had when each had its own."""
    value, entry = {**OLD_DEFAULTS, **config}, config['routes'].get(purpose)
    main = dict(value)
    if entry is not None:
        engine = {'backend': entry['backend'], **({'acp_agent': entry['acp_agent']} if entry['backend'] == 'acp' else {})}
        if any(main[key] != picked for key, picked in engine.items()):
            value.update({'runtime_source': 'bundled' if entry['backend'] == 'pi' else 'local', 'executable': None,
                          'auth_source': 'existing_login', 'provider': '', 'model': ''}, **engine)
        if entry['model'] is not None:
            value['model'] = entry['model']
        value['effort'] = entry['effort']
    return value


OLD_DEFAULTS = {'backend': 'pi', 'runtime_source': 'bundled', 'executable': None, 'auth_source': 'existing_login', 'provider': '',
                'model': '', 'effort': None, 'acp_agent': None}
CODEX, CLAUDE = ({'backend': backend, 'runtime_source': 'local'} for backend in ('codex', 'claude'))
WORK = ('understand', 'background', 'judge', 'memory')
# name, the provider of Pi's connection, a file from before one engine did all background work
OLD_FILES = (
    ('a key of its own behind Pi', 'deepseek', {'auth_source': 'api_key', 'provider': 'anthropic', 'model': 'sonnet', 'routes': {'chat': on('codex')}}),
    ("the app's own sign-in", 'deepseek', {**CODEX, 'auth_source': 'product_login', 'routes': {'chat': on('claude')}}),
    ('one purpose on a cloud Pi', 'deepseek', {**CODEX, 'routes': {'memory': on('pi')}}),
    ('a dearer model for the conversation', 'deepseek', {**CODEX, 'routes': {'chat': on('codex', 'dear', 'high')}}),
    ('all on one other engine', 'deepseek', {**CODEX, 'routes': dict.fromkeys(('chat', *WORK), on('claude', 'sonnet'))}),
    ('only the screen elsewhere', 'deepseek', {**CODEX, 'model': 'gpt', 'routes': {'understand': on('claude', 'sonnet'), 'background': on('codex', None, 'high')}}),
    ('Pi on this computer for one purpose', 'compatible', {**CODEX, 'routes': {'understand': on('claude'), 'memory': on('pi', 'qwen')}}),
    ('a keyless main Pi on this computer', 'compatible', {'auth_source': 'local_no_auth', 'model': 'qwen', 'routes': {'understand': on('claude')}}),
    ('an ACP agent started by npx', 'deepseek', {**CODEX, 'backend': 'acp', 'acp_agent': 'opencode', 'acp_launcher': 'npx', 'routes': {'chat': on('codex')}}),
    ('an ACP agent for the screen', 'deepseek', {**CODEX, 'acp_agent': 'opencode', 'acp_launcher': 'npx', 'routes': {'understand': on('acp', agent='opencode')}}),
    ('a program of its own', 'deepseek', {**CODEX, 'executable': os.path.abspath('/own/codex'), 'routes': {'chat': on('claude')}}),
    ('the OpenAI key', 'deepseek', {**CODEX, 'auth_source': 'api_key', 'provider': 'openai', 'model': 'gpt', 'routes': {'chat': on('claude')}}),
    ('the DeepSeek key of an ACP agent', 'deepseek', {**CODEX, 'backend': 'acp', 'acp_agent': 'deepseek-harness', 'auth_source': 'api_key', 'routes': {'chat': on('codex')}}),
)


class OldFileTests(PiConnectionCase):
    def setUp(self):
        super().setUp()
        self.pi = self.root / 'user-pi'; self.pi.mkdir()
        self.enterContext(patch.dict(os.environ, {'PI_CODING_AGENT_DIR': str(self.pi)}))
        self.use('anthropic', api_key='fake-anthropic-key')
        self.use('compatible', model='local-model')
        self.use('deepseek', api_key='fake-deepseek-key', model='cloud-model')
        self.rows += [{'backend': backend, 'path': path, 'entry_supported': True, 'authenticated': True, 'auth_method': 'api_key'}
                      for backend, path in (('codex', '/bin/codex'), ('codex', os.path.abspath('/own/codex')), ('claude', '/bin/claude'))]
        self.engine.logins = type('Logins', (), {'signed_in': lambda *_: True})()
        self.settings = self.engine.settings; self.settings.directory.mkdir()

    def goes_to(self, config):
        """What decides where a call goes and who pays."""
        address = self.engine._pi_connection(config).get('base_url') if config['backend'] == 'pi' else None
        return {'address': address, **{key: config[key] for key in OLD_DEFAULTS if config['backend'] == 'acp' or not key.startswith('acp_')}}

    def load(self):
        self.engine.settings = RuntimeSettings(self.settings.directory, self.models.on_this_computer)
        return [self.goes_to(self.engine.config(background=background)) for background in (False, True)]

    def write(self, file):
        atomic_write_text(self.settings.path, json.dumps({**file, 'scope_id': 'folder', 'unpriced_usd_per_mtok': {'input': 1, 'output': 2}}))

    def test_an_update_leaves_her_and_the_background_work_on_the_engines_they_had(self):
        for name, connection, file in OLD_FILES:
            with self.subTest(name):
                self.models.save({'provider': connection})
                self.write(file)
                before = {purpose: self.goes_to(old_route(file, purpose)) for purpose in ('chat', *WORK)}
                # The screen's engine for all, unless a purpose ran on this computer.
                work = next((before[purpose] for purpose in WORK if is_loopback(before[purpose]['address'] or '')), before['understand'])
                expected = [before['chat'], {**work, 'effort': before['background']['effort']}]
                self.assertEqual(self.load(), expected)
                saved = self.engine.settings.save(self.engine.settings.kept())
                self.assertEqual((self.load(), self.engine.settings.snapshot()), (expected, saved))
                self.write(file)
                raw = json.loads(self.settings.path.read_text(encoding='utf-8'))
                self.assertEqual(reset_local_data(self.settings.directory)[0], 200)
                self.assertEqual(json.loads(self.settings.path.read_text(encoding='utf-8')), {**raw, 'scope_id': None})

    def test_a_plan_is_found_whichever_engine_the_chat_is_on_and_without_one_the_reason_is_the_true_one(self):
        self.write({**CODEX, 'executable': os.path.abspath('/own/codex')}); self.load()
        self.engine.logins.signed_in = lambda *_: False
        found = lambda: {backend: (config := self.engine.plan_config(backend)) and (config['backend'], config['auth_source'], config['executable'])
                         for backend in ('claude', 'codex')}
        why = lambda: [self.engine.no_plan(backend) for backend in ('claude', 'codex')]
        self.assertEqual(found(), {'claude': None, 'codex': None}, 'each is signed in with an API key')
        self.assertEqual(why(), ['plan_required'] * 2)
        for row in self.rows:
            row['auth_method'] = {'claude': 'claude.ai', 'codex': 'chatgpt'}.get(row['backend'])
        self.assertEqual(found(), {'claude': ('claude', 'existing_login', None), 'codex': ('codex', 'existing_login', os.path.abspath('/own/codex'))})
        for row in self.rows:
            row['authenticated'] = False
        self.engine.logins.signed_in = lambda backend, *_: backend == 'claude'
        self.assertEqual(found(), {'claude': ('claude', 'product_login', None), 'codex': None})
        self.assertEqual(self.engine.no_plan('codex'), 'auth_required')
        self.engine.logins.signed_in = lambda *_: None
        self.assertEqual(why(), ['status_unavailable'] * 2, "the app's own sign-in gave no answer")
        self.engine.logins.signed_in = lambda *_: False
        for row in self.rows:
            row['auth_error'] = 'status_unavailable'
        self.assertEqual(why(), ['status_unavailable'] * 2)
        for row in self.rows:
            row['entry_supported'] = False
        self.assertEqual(why(), ['runtime_protocol_unavailable'] * 2)
        self.rows.clear()
        self.assertEqual(why(), ['runtime_unavailable'] * 2)

    def test_claude_code_on_a_key_never_goes_over_to_the_plan(self):
        for row in self.rows:
            row['auth_method'] = {'claude': 'claude.ai', 'codex': 'chatgpt'}.get(row['backend'])
        self.engine.server.no_character = True  # which a collaboration does without
        keyed = {**CLAUDE, 'auth_source': 'api_key'}
        for name, file, on_key in (('the chat', keyed, True), ('the background work', {**CODEX, 'background': {**engine_defaults('claude'), **keyed, 'acp_agent': None}}, True),
                                   ('no engine', CODEX, False)):
            with self.subTest(name):
                self.write(file); self.load()
                self.assertEqual(self.engine.claude_key() is not None, on_key)
                self.assertEqual(self.engine.plan_config('claude')['auth_source'], 'api_key' if on_key else 'existing_login')
        self.write(keyed); self.load()
        self.models.save({'provider': 'anthropic', 'clear_key': True})
        self.assertEqual(self.engine.config()['auth_source'], 'api_key')
        self.assertIsNone(self.engine.plan_config('claude'))
        self.assertEqual(self.engine.no_plan('claude'), 'key_missing')
        with self.assertRaisesRegex(ValueError, 'missing_provider_api_key'):
            self.engine.claude_key()

    def test_claude_code_gets_the_key_from_a_command_that_prints_only_the_key_it_was_made_for(self):
        self.write({**CLAUDE, 'auth_source': 'api_key'}); self.load()
        settings = self.engine.claude_key()
        self.assertNotIn('fake-anthropic-key', json.dumps(settings))
        _, *flags, script, directory, name = [part.strip('"') for part in shlex.split(settings['apiKeyHelper'], posix=sys.platform != 'win32')]

        def printed():
            with patch('infra.platform.secret_store', lambda _: self.models.secrets), patch.object(sys, 'argv', [script, directory, name]), \
                    redirect_stdout(io.StringIO()) as out:
                runpy.run_path(script)
            return out.getvalue()
        self.assertEqual(printed(), 'fake-anthropic-key')
        self.models.save({'provider': 'anthropic', 'api_key': 'another-key', 'base_url': 'https://proxy.example'})
        with self.assertRaises(SystemExit):
            printed()

    def test_whether_pi_runs_on_this_computer_is_not_saved_before_it_is_known(self):
        models = self.pi / 'models.json'
        for url, backend in (('http://127.0.0.1:1234/v1', 'pi'), ('https://relay.example/v1', 'claude')):
            with self.subTest(url=url):
                models.write_text('{broken', encoding='utf-8')
                self.models.save({'provider': 'pi_catalog', 'pi_provider': 'relay'})
                self.write({**CODEX, 'routes': {'understand': on('claude'), 'memory': on('pi', 'm')}})
                self.engine.settings = RuntimeSettings(self.settings.directory, self.models.on_this_computer)
                self.engine.settings.save({**self.engine.settings.kept(), 'max_budget_usd': 2.5})
                models.write_text(json.dumps({'providers': {'relay': {'baseUrl': url, 'apiKey': 'fake'}}}), encoding='utf-8')
                for settings in (self.engine.settings, RuntimeSettings(self.settings.directory, self.models.on_this_computer)):
                    self.assertEqual((settings.snapshot()['background']['backend'], settings.snapshot()['max_budget_usd']), (backend, 2.5))

    def test_the_users_own_pi_file_says_nothing_of_a_connection_of_the_apps(self):
        (self.pi / 'models.json').write_text('{broken', encoding='utf-8')
        self.models.save({'provider': 'deepseek'})
        self.write({**CODEX, 'routes': {'memory': on('pi')}})
        self.load()
        self.assertIsNone(self.engine.settings.snapshot()['background'], 'the screen stays with Codex')

    def test_an_acp_agent_of_codex_or_claude_code_is_now_that_engine_and_another_one_stays_picked(self):
        for agent, engine in (('claude-acp', ('claude', None)), ('codex-acp', ('codex', None)), ('goose', ('acp', 'goose')),
                              ('kimi-code', ('acp', 'kimi'))):
            for launcher in ('local', 'npx', 'uvx'):
                acp = {'backend': 'acp', 'acp_agent': agent, 'acp_launcher': launcher, 'runtime_source': 'local', 'executable': None,
                       'auth_source': 'existing_login', 'provider': '', 'model': 'm', 'effort': 'high'}
                files = {'main': acp, 'background': {**CODEX, 'model': 'gpt', 'background': acp},
                         'a purpose of its own': {**CODEX, 'model': 'gpt', 'routes': {'understand': on('acp', 'm', agent=agent), 'background': on('acp', 'm', 'high', agent)}},
                         'a purpose not settled yet': {**CODEX, 'model': 'gpt', 'routes': dict.fromkeys(WORK, acp)}}
                for name, file in files.items():
                    with self.subTest(agent=agent, launcher=launcher, file=name):
                        self.write(file)
                        settings = RuntimeSettings(self.settings.directory, self.models.on_this_computer)
                        moved = settings.snapshot() if name == 'main' else settings.snapshot()['background']
                        self.assertEqual((moved['backend'], moved['acp_agent'], moved['model'], moved['effort']), (*engine, 'm', 'high'))
                        self.assertNotIn('acp_launcher', moved)
                        self.assertEqual(settings.of_job(file), settings.snapshot() | {'scope_id': None})
        self.write({**CODEX, 'acp_agent': 'claude-acp', 'model': 'gpt'})
        now = RuntimeSettings(self.settings.directory, self.models.on_this_computer).snapshot()
        self.assertEqual((now['backend'], now['acp_agent'], now['model']), ('codex', None, 'gpt'), 'an agent only remembered moves nothing')

    def test_a_job_from_before_goes_on_with_the_engine_it_was_given(self):
        job = {**CODEX, 'routes': {'background': on('claude', 'opus')}}
        background = self.engine.settings.of_job(job)['background']
        self.assertEqual((background['backend'], background['model']), ('claude', 'opus'))
        now = self.engine.settings.snapshot()
        self.assertEqual(self.engine.settings.of_job(now), now)

    def test_the_effort_an_engine_keeps_for_itself_does_not_move_the_engine(self):
        file = {**CODEX, 'effort': 'inherit', 'routes': {purpose: on('claude', 'opus', 'inherit') for purpose in ('chat', *WORK)}}
        self.write(file)
        self.load()
        now = self.engine.settings.snapshot()
        self.assertEqual((now['backend'], now['model'], now['effort'], now['background']), ('claude', 'opus', None, None))

    def test_a_pi_provider_kept_with_the_engine_moves_into_the_model_connection(self):
        pi = {**OLD_DEFAULTS, 'provider': 'deepseek', 'model': 'deepseek-pro', 'auth_source': 'api_key', 'background': None}
        engine = lambda value: {key: value[key] for key in ENGINE}  # noqa: E731
        codex = {**CODEX, 'background': None}
        for name, connection, file, main, background, moved in (
                ('hers', 'compatible', pi, '', None, ('deepseek', 'deepseek-pro')),
                ('hers, and the same one behind it', 'compatible', {**pi, 'background': engine({**pi, 'model': 'deepseek-flash'})}, '', '', ('deepseek', 'deepseek-pro')),
                ('the background one', 'compatible', {**codex, 'background': engine(pi)}, '', '', ('deepseek', 'deepseek-pro')),
                ('one from the Pi catalog', 'compatible', {**pi, 'provider': 'groq'}, '', None, ('pi_catalog', 'deepseek-pro')),
                # Another account than hers does the background work: it stays with it.
                ('a background one of its own', 'deepseek', {**pi, 'provider': '', 'background': engine({**pi, 'provider': 'compatible', 'model': 'local-model'})},
                 '', 'compatible', ('deepseek', 'cloud-model')),
                # One on the connection stays with the account the connection had.
                ('hers, with the connection behind it', 'compatible', {**pi, 'background': engine({**OLD_DEFAULTS, 'model': ''})}, '', 'compatible', ('deepseek', 'deepseek-pro')),
                ('hers, with another model of the same account behind it', 'deepseek', {**pi, 'background': engine({**OLD_DEFAULTS, 'model': ''})}, '', '', ('deepseek', 'deepseek-pro')),
                ('hers, with the ChatGPT sign-in behind it', 'chatgpt', {**pi, 'background': engine({**OLD_DEFAULTS, 'model': 'gpt'})}, 'deepseek', '', ('chatgpt', ''))):
            with self.subTest(name):
                self.models.save({'provider': 'deepseek', 'model': 'cloud-model'})
                self.models.save({'provider': connection})
                atomic_write_text(self.settings.path, json.dumps(file))
                self.engine.settings = RuntimeSettings(self.settings.directory, self.models.on_this_computer)
                behind = self.engine.settings.snapshot()['background']
                goes = lambda config: config and (self.engine._pi_connection(config), self.engine._model(config))  # noqa: E731
                before = goes(behind)
                self.engine.one_connection()
                self.assertEqual(goes(self.engine.settings.snapshot()['background']), before)
                for settings in (self.engine.settings, RuntimeSettings(self.settings.directory, self.models.on_this_computer)):
                    now = settings.snapshot()
                    self.assertEqual((now['provider'], now['background'] and now['background']['provider']), (main, background))
                saved = self.models.snapshot()
                self.assertEqual((saved['provider'], saved['backends'][saved['provider']]['model']), moved)
        self.assertEqual(self.models.snapshot()['backends']['pi_catalog']['pi_provider'], 'groq')

    def test_every_effort_level_an_engine_lists_can_be_chosen(self):
        listed = row('gpt', None, ['low', 'max', 'ultra', 'persistent'], 'ultra', True)
        self.assertEqual((listed['efforts'], listed['default_effort']), (['low', 'max', 'ultra', 'persistent'], 'ultra'))
        for effort in (None, *listed['efforts']): self.assertEqual(RuntimeSettings.validate({'effort': effort})['effort'], effort)
        for effort in ('', 'two words', '--model', 3): self.assertRaisesRegex(ValueError, 'invalid_runtime_effort', RuntimeSettings.validate, {'effort': effort})
        option = lambda *levels: [{'id': 'think', 'category': 'thought_level', 'type': 'select', 'options': [{'value': level} for level in levels]}]  # noqa: E731
        for levels, asked, taken in ((('low', 'high', 'ultra'), 'ultra', 'ultra'), (('low', 'high', 'ultra'), 'max', 'high'),
                                     (('quick', 'deep'), 'deep', 'deep'), (('low', 'high'), 'ultra', 'ultra')):
            with self.subTest(levels, asked=asked): self.assertEqual(nearest_effort(option(*levels), asked), taken)

    def test_a_route_past_reading_follows_the_main_engine(self):
        for routes in ('bad', {'understand': on('gone')}, {'understand': 'bad'}, {'understand': on('acp')}):
            with self.subTest(routes=routes):
                self.write({**CODEX, 'model': 'gpt', 'routes': routes})
                self.load()
                self.assertEqual((self.engine.settings.snapshot()['model'], self.engine.settings.snapshot()['background']), ('gpt', None))
