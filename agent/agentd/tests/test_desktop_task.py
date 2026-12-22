"""The kernel session and desktop bridge are scripted fakes; no model or desktop input is used."""
import base64
import importlib
import json
from pathlib import Path
import sys
import struct
import zlib
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tool_gateway.gateway import SessionKey

TARGET = {'pid': 123, 'window_id': 7}
CONFIG = {'backend': 'codex', 'auth_source': 'existing_login', 'timeout_seconds': 900, 'max_turns': 24}
ELEMENTS = [{'element_id': 'e0', 'role': 'AXButton', 'enabled': True,
             'bounds': {'x': 10, 'y': 20, 'width': 100, 'height': 30}, 'actions': ['AXPress']},
            {'element_id': 'e1', 'role': 'AXTextField', 'enabled': True,
             'bounds': {'x': 50, 'y': 60, 'width': 200, 'height': 20}, 'actions': []}]


class Bridge:
    def __init__(self):
        def chunk(kind, data):
            return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
        data = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 800, 600, 8, 2, 0, 0, 0))
                + chunk(b'IDAT', zlib.compress((b'\0' + b'\xff\0\0' * 800) * 600)) + chunk(b'IEND', b''))
        self.image = base64.b64encode(data).decode()
        self.calls, self.error = [], None
        self.acted = {}  # what an act's answer adds, e.g. {'user_acted': True}

    def window(self, **fields):
        return {'snapshot_id': 's' + str(len(self.calls)), 'tree': 'e0 button\n\te1 text field', 'mode': 'full',
                'lines': 2, 'truncated': False, 'elements': ELEMENTS, 'focused': 'e1', 'selected_text': None,
                'pointer': None, 'target': {**TARGET, 'bundle_id': 'test.app',
                                            'bounds': {'x': 20, 'y': 30, 'width': 400, 'height': 300}}, **fields}

    def __call__(self, name, args, **kwargs):
        self.calls.append((name, args, kwargs))
        if self.error:
            return {'error': {'code': self.error, 'message': self.image}}
        if name == 'desktop_observe':
            return self.window(**({'image': {'mime_type': 'image/png', 'data': self.image}} if args.get('include_image') else {}))
        # The shell's act: the window once it settled, as a diff against the snapshot acted on.
        return self.window(**{'action_id': 'a', 'effect': 'unverifiable', 'verified': False, 'tree': '~\t1 text field', 'mode': 'diff',
                              **self.acted})


class Session:
    """A scripted kernel: calls its tools in order, then ends with text; loop repeats the last call forever."""
    def __init__(self, script, text='', loop=False, after=None):
        self.script, self.text, self.loop, self.after = list(script), text, loop, after
        self.results, self.closed, self.cancelled_seen = [], False, False

    def stream(self, prompt, *, system_prompt, history, cancelled, tool_handler, run_id=None):
        self.prompt, self.system, self.history = prompt, system_prompt, history
        yield {'type': 'ready'}
        index = 0
        while True:
            if cancelled():
                self.cancelled_seen = True
                yield {'type': 'result', 'success': False, 'subtype': 'cancelled'}
                return
            if index >= len(self.script) and not self.loop:
                if self.text:
                    yield {'type': 'text_delta', 'text': self.text}
                yield {'type': 'result', 'success': True}
                return
            name, args = self.script[min(index, len(self.script) - 1)]
            index += 1
            result = tool_handler(name, args)
            self.results.append((name, result))
            if self.after:
                self.after(name)
            yield {'type': 'tool_finished', 'name': name, 'result': result}

    def close(self):
        self.closed = True


class DesktopTaskTests(unittest.TestCase):
    def module(self):
        return importlib.import_module('tool_gateway.computer_toolset')

    def run_task(self, *script, args=None, bridge=None, current=lambda: True, text='', loop=False, after=None, kernel=Session):
        self.bridge = bridge or Bridge()
        self.session = kernel(script, text, loop, after)
        self.trace, self.factory_calls = [], []
        def factory(definitions, config):
            self.factory_calls.append((definitions, config))
            return self.session
        return self.module().run_desktop_task(self.bridge, args or {'target': TARGET, 'goal': 'Open the tab'},
            config=CONFIG, session_factory=factory, is_current=current, report=self.trace.append)

    def test_text_only_pi_can_refresh_the_tree_and_act_without_an_image_or_pixel_guess(self):
        class TextSession(Session):
            def stream(self, *args, **options):
                for event in super().stream(*args, **options):
                    if event["type"] == "ready":
                        event["modalities"] = ["text"]
                    yield event
        with patch.dict(CONFIG, backend="pi"):
            result = self.run_task(("screenshot", {}), ("click", {"x": 50, "y": 40}),
                                   ("desktop_observe", {}), ("press", {"element_id": "e0"}),
                                   ("done", {"result": "Check the result"}), kernel=TextSession)
        self.assertEqual(result["code"], "completed")
        self.assertEqual(self.session.results[0][1]["error"]["code"], "model_images_unavailable")
        self.assertEqual(self.session.results[1][1]["error"]["code"], "element_required")
        self.assertEqual([name for name, _, _ in self.bridge.calls], ["desktop_observe", "desktop_observe", "desktop_act"])
        self.assertFalse(any(args.get("include_image") for _, args, _ in self.bridge.calls))
        self.assertEqual(self.bridge.calls[-1][1], {"action": "press", "element_id": "e0", "snapshot_id": "s2"})

    def test_the_computer_use_plug_in_declares_all_a_task_sends_the_model(self):
        from infra.plugins_generated import PLUGINS
        class Window(Bridge):
            def window(self, **fields):
                return super().window(**{'selected_text': 'Quarterly report', **fields})
        self.run_task(('screenshot', {}), ('done', {'result': 'Seen.'}), bridge=Window())
        sent = json.dumps([self.session.prompt, self.session.results], ensure_ascii=False)
        kinds = {kind for kind, seen in (('kernel', 'Open the tab' in self.session.prompt),
                                         ('wintext', 'Quarterly report' in sent),
                                         ('shot', self.bridge.image in sent)) if seen}
        self.assertEqual(kinds, {'kernel', 'wintext', 'shot'})
        self.assertLessEqual(kinds, set(next(p['outbound'] for p in PLUGINS if p['id'] == 'computer_use')))

    def test_sub_run_screenshots_clicks_and_returns_done(self):
        result = self.run_task(('screenshot', {}), ('click', {'x': 400, 'y': 150}), ('screenshot', {}),
                               ('done', {'result': 'The tab is open.'}))
        self.assertEqual(result, {'code': 'completed', 'actions': 3, 'effect': 'unverifiable', 'result': 'The tab is open.'})
        definitions, config = self.factory_calls[0]
        self.assertEqual([d['name'] for d in definitions], ['screenshot', 'press', 'click', 'type', 'scroll', 'key', 'right_click',
                                                            'double_click', 'drag', 'select', 'insert_text', 'done'])
        self.assertTrue(all(set(d) == {'name', 'description', 'input_schema'} for d in definitions))
        self.assertEqual((config['backend'], config['timeout_seconds']), ('codex', self.module().MAX_SECONDS))
        self.assertEqual((self.session.system, self.session.history), (self.module().SYSTEM, []))
        self.assertTrue(self.session.prompt.startswith('Open the tab\n\n<window>\n'))
        calls = self.bridge.calls
        self.assertEqual([c[0] for c in calls], ['desktop_observe', 'desktop_observe', 'desktop_act', 'desktop_observe'])
        self.assertEqual(calls[1][1], {'target': TARGET, 'include_image': True, 'include_text': True})
        self.assertEqual(calls[2][1], {'snapshot_id': 's2', 'action': 'click', 'x': 200, 'y': 75})
        self.assertEqual(calls[3][1]['target'], TARGET)
        self.assertTrue(all(0 < c[2]['timeout'] <= self.module().MAX_SECONDS for c in calls))
        shot = self.session.results[0][1]['content']
        self.assertEqual(shot[1], {'type': 'image', 'mimeType': 'image/png', 'data': self.bridge.image})
        self.assertEqual(shot[0]['text'], 'screenshot 800x600 pixels\napp test.app | window 7 | snapshot s2 | focused e1 | '
                                          'pointer none | truncated no | diff no\ne0 button\n\te1 text field')
        self.assertTrue(self.session.closed)
        self.assertEqual(self.session.results[-1], ('done', {'ok': True}))
        self.assertEqual(self.trace, [{'member': 'screenshot', 'count': 1, 'code': 'ok'},
                                      {'member': 'click', 'count': 2, 'code': 'ok'},
                                      {'member': 'screenshot', 'count': 3, 'code': 'ok'}])
        self.assertNotIn(self.bridge.image, json.dumps([result, self.trace]))

    def test_the_examples_of_a_shortcut_and_an_app_id_are_ones_this_system_takes(self):
        from infra.platform import SHORTCUT_MODIFIER
        from tool_gateway.computer_use import TARGET as TARGET_SCHEMA
        key = next(tool for tool in self.module().TOOLS if tool['name'] == 'key')
        self.assertIn(f'such as {SHORTCUT_MODIFIER}+s.', key['description'])
        for app_id in ('com.apple.mail', 'notepad.exe'):
            self.assertIn(app_id, TARGET_SCHEMA['properties']['bundle_id']['description'])

    def test_an_app_named_by_its_file_or_shown_name_is_the_window_the_shell_found(self):
        for names, code in ((['Notepad.exe', '记事本'], 'completed'), (['Code.exe', 'Visual Studio Code'], 'target_changed')):
            class Packaged(Bridge):
                def window(self, **fields):
                    window = super().window(**fields)
                    return {**window, 'app_names': names,
                            'target': {**window['target'], 'bundle_id': 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App'}}
            with self.subTest(names=names):
                result = self.run_task(('screenshot', {}), ('done', {'result': 'Seen.'}), bridge=Packaged(),
                                       args={'target': {'bundle_id': 'notepad.exe'}, 'goal': 'Look'})
                self.assertEqual(result['code'], code)

    def test_with_screenshots_off_a_screenshot_gives_the_controls_and_says_so_and_a_point_is_refused(self):
        class Withheld(Bridge):
            def __call__(self, name, args, **kwargs):
                result = super().__call__(name, args, **kwargs)
                return {**{k: v for k, v in result.items() if k != 'image'}, 'image_withheld': 'screenshots_off'} \
                    if args.get('include_image') else result
        result = self.run_task(('screenshot', {}), ('click', {'x': 50, 'y': 40}), ('press', {'element_id': 'e0'}),
                               ('done', {'result': 'ok'}), bridge=Withheld())
        self.assertEqual(result['code'], 'completed')
        [shown] = self.session.results[0][1]['content']
        self.assertIn('附带截图', shown['text'])
        self.assertIn('e0 button', shown['text'])
        self.assertEqual(self.session.results[1][1]['error']['code'], 'element_required')
        self.assertEqual(self.bridge.calls[-1][1], {'action': 'press', 'element_id': 'e0', 'snapshot_id': 's2'})

    def test_keys_right_and_double_clicks_drags_selections_and_inserted_text_map_to_bridge_actions(self):
        result = self.run_task(('screenshot', {}), ('key', {'key': 's', 'modifiers': ['cmd']}), ('right_click', {'element_id': 'e1'}),
                               ('screenshot', {}), ('double_click', {'x': 200, 'y': 100}),
                               ('screenshot', {}), ('drag', {'element_id': 'e0', 'to_x': 400, 'to_y': 300}),
                               ('screenshot', {}), ('drag', {'x': 0, 'y': 0, 'to_x': 100, 'to_y': 50}),
                               ('select', {'element_id': 'e1', 'text': 'hello'}),
                               ('select', {'element_id': 'e1', 'start': 0, 'length': 2}), ('insert_text', {'text': 'bread'}),
                               ('insert_text', {'element_id': 'e1', 'text': 'x'}), ('key', {'key': 'return', 'element_id': 'e1'}),
                               ('done', {'result': 'ok'}))
        self.assertEqual(result['code'], 'completed')
        acts = [c[1] for c in self.bridge.calls if c[0] == 'desktop_act']
        self.assertEqual(acts, [{'snapshot_id': 's2', 'action': 'key', 'key': 's', 'modifiers': ['cmd']},
                                {'snapshot_id': 's3', 'action': 'right_click', 'x': 150, 'y': 70},
                                {'snapshot_id': 's5', 'action': 'double_click', 'x': 100, 'y': 50},
                                {'snapshot_id': 's7', 'action': 'drag', 'x': 60, 'y': 35, 'to_x': 200, 'to_y': 150},
                                {'snapshot_id': 's9', 'action': 'drag', 'x': 0, 'y': 0, 'to_x': 50, 'to_y': 25},
                                {'snapshot_id': 's10', 'action': 'select', 'element_id': 'e1', 'text': 'hello'},
                                {'snapshot_id': 's11', 'action': 'select', 'element_id': 'e1', 'start': 0, 'length': 2},
                                {'snapshot_id': 's12', 'action': 'insert_text', 'text': 'bread'},
                                {'snapshot_id': 's13', 'action': 'insert_text', 'element_id': 'e1', 'text': 'x'},
                                {'snapshot_id': 's14', 'action': 'key', 'key': 'return', 'element_id': 'e1'}])

    def test_a_point_is_taken_only_against_the_screenshot_of_the_latest_snapshot(self):
        result = self.run_task(('screenshot', {}), ('press', {'element_id': 'e0'}), ('click', {'x': 400, 'y': 150}),
                               ('screenshot', {}), ('click', {'x': 400, 'y': 150}), ('done', {'result': 'x'}))
        self.assertEqual(result['code'], 'completed')
        self.assertEqual(self.session.results[2][1]['error']['code'], 'screenshot_required',
                         "the act's settled window comes without an image")
        self.assertEqual([c[0] for c in self.bridge.calls],
                         ['desktop_observe', 'desktop_observe', 'desktop_act', 'desktop_observe', 'desktop_act'])
        self.assertEqual(self.bridge.calls[4][1], {'snapshot_id': 's4', 'action': 'click', 'x': 200, 'y': 75})

    def test_a_stop_during_an_action_still_ends_the_run_at_once(self):
        class Stopped(Bridge):
            def __call__(self, name, args, **kwargs):
                if name == 'desktop_act':
                    self.calls.append((name, args, kwargs))
                    return {'error': {'code': 'stopped', 'retryable': False}}
                return super().__call__(name, args, **kwargs)
        result = self.run_task(('screenshot', {}), ('click', {'x': 1, 'y': 1}), ('screenshot', {}), bridge=Stopped())
        self.assertEqual((result['code'], result['actions']), ('stopped', 2))
        self.assertEqual([c[0] for c in self.bridge.calls], ['desktop_observe', 'desktop_observe', 'desktop_act'])

    def test_step_limit_stops_a_looping_kernel(self):
        result = self.run_task(('screenshot', {}), loop=True)
        self.assertEqual((result['code'], result['actions']), ('action_limit', self.module().MAX_STEPS))
        self.assertEqual(len(self.bridge.calls), 1 + self.module().MAX_STEPS, 'the read before the kernel starts is no step')
        self.assertTrue(self.session.cancelled_seen)
        result = self.run_task(('screenshot', {}), loop=True, args={'target': TARGET, 'goal': 'look', 'max_actions': 2})
        self.assertEqual((result['code'], result['actions'], len(self.bridge.calls)), ('action_limit', 2, 3))

    def test_run_going_stale_cancels_before_the_next_action(self):
        state = {'current': True}
        def after(name):
            state['current'] = False
        result = self.run_task(('screenshot', {}), ('click', {'x': 1, 'y': 1}), current=lambda: state['current'], after=after)
        self.assertEqual(result['code'], 'run_cancelled')
        self.assertEqual([c[0] for c in self.bridge.calls], ['desktop_observe', 'desktop_observe'])
        self.assertTrue(self.session.cancelled_seen)
        result = self.run_task(('screenshot', {}), current=lambda: False)
        self.assertEqual((result['code'], self.factory_calls, self.bridge.calls), ('run_cancelled', [], []))

    def test_a_feature_that_is_off_stops_without_retry(self):
        bridge = Bridge(); bridge.error = 'disabled'
        result = self.run_task(('screenshot', {}), ('screenshot', {}), bridge=bridge)
        self.assertEqual(result['code'], 'disabled')
        self.assertEqual(len(bridge.calls), 1)
        self.assertNotIn(bridge.image, json.dumps(result))

    def test_without_accessibility_the_task_ends_at_once_saying_which_permission_and_where(self):
        from tool_gateway.computer_use import ComputerUseError
        from tool_gateway.desktop import DesktopLeases
        shell = json.loads(Path(__file__).resolve().parents[3].joinpath('protocol/i18n/zh-Hans/appMain.json')
                           .read_text(encoding='utf-8'))['controlError']['axPermission']
        # The shell names Accessibility for every grant the Mac helper lacks; the helper's own words say which it was.
        for grant, told in (('Accessibility', True), ('Screen Recording', False)):
            lease = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
            key = SessionKey('character', 'run', None)
            with self.subTest(grant), patch('tool_gateway.desktop.ComputerControlClient') as client:
                client.return_value.timeout = 195
                client.return_value.call.side_effect = ComputerUseError(
                    'ax_permission_required', f'{shell}（helper: the helper lacks the {grant} grant）')
                result = self.run_task(('screenshot', {}), loop=True, bridge=lambda name, args, **options:
                                       lease.computer_call(key, name, args, **options))
                self.assertEqual((result['code'], result['actions'], result['effect']), ('permission_denied', 0, 'not_executed'))
                self.assertEqual('辅助功能' in result.get('result', ''), told)
                self.assertEqual(client.return_value.call.call_count, 1, 'no retry once the grant is missing')
                self.assertEqual(self.factory_calls, [])
            lease.release_all('shutdown')
        class Revoked(Bridge):
            def __call__(self, name, args, **kwargs):
                if self.calls:
                    self.calls.append((name, args, kwargs))
                    return {'error': {'code': 'permission_denied', 'retryable': False, 'message': shell}}
                return super().__call__(name, args, **kwargs)
        result = self.run_task(('screenshot', {}), loop=True, bridge=Revoked())
        self.assertEqual((result['code'], result['actions'], result['result']), ('permission_denied', 1, shell))
        self.assertEqual(len(self.bridge.calls), 2, 'a grant lost mid-task ends it at once too')

    def test_success_without_a_result_is_incomplete(self):
        result = self.run_task(('screenshot', {}), ('done', {}))
        self.assertEqual(self.session.results[1][1]['error']['code'], 'invalid_action')
        self.assertEqual((result['code'], 'result' in result), ('kernel_incomplete', False))

    def test_sub_run_session_has_no_harness_tools_and_an_empty_workspace_of_its_own(self):
        import tempfile
        from character_agent.harness.cli_transports import ClaudeConfig, CodexConfig
        from character_agent.integration import CharacterAgentController
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        enable = patch('character_agent.integration.plugins.on', return_value=True)
        for backend, check in (('pi', None), ('codex', CodexConfig), ('claude', ClaudeConfig)):
            with self.subTest(backend=backend):
                harness = Mock()
                controller = Mock(session_factory_override=None, state_dir=Path(tmp.name))
                controller._model.return_value = 'model'
                controller.settings.workspace.return_value = '/shared'
                config = {'backend': backend, 'auth_source': 'existing_login', 'runtime_source': 'local', 'web_access': 'off'}
                with enable, patch.dict('character_agent.integration.HARNESSES', {backend: harness}):
                    CharacterAgentController._session_factory(controller, ['tool'], config, 'desktop-task-x',
                                                              native_tools=False, private_workspace=True, max_turns=9)
                common = harness.session.call_args.args[2]
                self.assertFalse(common['native_tools'])
                self.assertEqual(common.get('max_turns'), 9 if backend == 'pi' else None)
                if check is not None:
                    check(**common, cli_path=str(Path(tmp.name, backend)), auth_mode='existing_login').validate()
                workspace = Path(common['workspace_dir'])
                self.assertEqual(workspace.parent, Path(tmp.name, 'character-agent', 'runner', backend, 'jobs', 'desktop-task-x'))
                self.assertEqual(list(workspace.iterdir()), [])
                if sys.platform != 'win32':
                    self.assertEqual(workspace.stat().st_mode & 0o777, 0o700)

    def test_task_run_end_releases_even_a_conversation_lease(self):
        from tool_gateway.desktop import DesktopLeases
        lease = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        key = SessionKey('character', 'run', 'conversation')
        lease.enter(key)
        with patch('tool_gateway.desktop.ComputerControlClient') as client, patch.object(lease, '_revoke') as revoke:
            client.return_value.call.return_value, client.return_value.timeout = {'enabled': True}, 195
            lease.computer_call(key, 'desktop_status', {}, timeout=2)
            lease.release('run', 'run_end')
            self.assertEqual(revoke.call_count, 1, 'desktop_task must not retain the lease past run_end')
            self.assertEqual(lease._held, {})
        lease.release_all('shutdown')
