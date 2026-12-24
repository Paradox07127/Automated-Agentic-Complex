"""The kernel session and desktop bridge are scripted fakes; no model or desktop input is used."""
import base64
import itertools
import json
from pathlib import Path
import sys
import struct
import zlib
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tool_gateway import computer_toolset

TARGET = {'pid': 123, 'window_id': 7}
CONFIG = {'backend': 'codex', 'auth_source': 'existing_login', 'timeout_seconds': 900}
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
        self.calls = []

    def window(self, **fields):
        return {'snapshot_id': 's' + str(len(self.calls)), 'tree': 'e0 button\n\te1 text field', 'mode': 'full',
                'lines': 2, 'truncated': False, 'elements': ELEMENTS, 'focused': 'e1', 'selected_text': None,
                'pointer': None, 'target': {**TARGET, 'bundle_id': 'test.app',
                                            'bounds': {'x': 20, 'y': 30, 'width': 400, 'height': 300}}, **fields}

    def __call__(self, name, args, **kwargs):
        self.calls.append((name, args, kwargs))
        if name == 'desktop_observe':
            return self.window(**({'image': {'mime_type': 'image/png', 'data': self.image}} if args.get('include_image') else {}))
        # The shell's act: the window once it settled, as a diff against the snapshot acted on.
        return self.window(**{'action_id': 'a', 'effect': 'unverifiable', 'verified': False, 'tree': '~\t1 text field', 'mode': 'diff'})


class Session:
    """A scripted kernel: calls its tools in order, then ends with text."""
    def __init__(self, script, text='', after=None):
        self.script, self.text, self.after = list(script), text, after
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
            if index >= len(self.script):
                if self.text:
                    yield {'type': 'text_delta', 'text': self.text}
                yield {'type': 'result', 'success': True}
                return
            name, args = self.script[index]
            index += 1
            result = tool_handler(name, args)
            self.results.append((name, result))
            if self.after:
                self.after(name)
            yield {'type': 'tool_finished', 'name': name, 'result': result}

    def close(self):
        self.closed = True


class DesktopTaskTests(unittest.TestCase):

    def run_task(self, *script, args=None, bridge=None, current=lambda: True, text='', after=None):
        self.bridge = bridge or Bridge()
        self.session = Session(script, text, after)
        self.trace, self.factory_calls, self.finished = [], [], []
        def factory(definitions, config):
            self.factory_calls.append((definitions, config))
            return self.session
        return computer_toolset.run_desktop_task(self.bridge, args or {'target': TARGET, 'goal': 'Open the tab'},
            config=CONFIG, session_factory=factory, is_current=current, report=self.trace.append,
            finished=self.finished.append)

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

    def test_a_point_is_taken_only_against_the_screenshot_of_the_latest_snapshot(self):
        result = self.run_task(('screenshot', {}), ('press', {'element_id': 'e0'}), ('click', {'x': 400, 'y': 150}),
                               ('screenshot', {}), ('click', {'x': 400, 'y': 150}), ('done', {'result': 'x'}))
        self.assertEqual(result['code'], 'completed')
        self.assertEqual(self.session.results[2][1]['error']['code'], 'screenshot_required',
                         "the act's settled window comes without an image")
        self.assertEqual([c[0] for c in self.bridge.calls],
                         ['desktop_observe', 'desktop_observe', 'desktop_act', 'desktop_observe', 'desktop_act'])
        self.assertEqual(self.bridge.calls[4][1], {'snapshot_id': 's4', 'action': 'click', 'x': 200, 'y': 75})

    def test_a_picture_withheld_for_a_password_control_leaves_the_run_to_the_controls(self):
        class Secure(Bridge):
            def window(self, **fields):
                return super().window(**({'image_withheld': 'secure_input'} if fields.pop('image', None) else {}), **fields)
        result = self.run_task(('screenshot', {}), ('click', {'x': 1, 'y': 1}), ('press', {'element_id': 'e0'}), ('done', {'result': 'x'}),
                               bridge=Secure())
        self.assertEqual(result['code'], 'completed')
        self.assertEqual(self.session.results[1][1]['error']['code'], 'element_required')
        self.assertIn('password control', json.dumps(self.session.results[1][1]))
        self.assertEqual(self.bridge.calls[-1][1], {'snapshot_id': 's2', 'action': 'press', 'element_id': 'e0'})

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

    def test_a_task_of_many_steps_goes_on_to_its_end(self):
        for mode, step in (('act', 'press'), ('guide', 'desktop_show')):
            minutes = itertools.count(step=60)
            steps = [(step, {'element_id': 'e0', **({'text': 'Here'} if mode == 'guide' else {})})] * 40
            with self.subTest(mode=mode), patch.object(computer_toolset.time, 'monotonic', lambda: next(minutes)):
                result = self.run_task(*steps, ('done', {'result': 'All filled in.'}),
                                       args={'target': TARGET, 'goal': 'Fill in the form', 'mode': mode})
            self.assertEqual((result['code'], result['actions'], result['result']), ('completed', 40, 'All filled in.'))

    def test_run_going_stale_cancels_before_the_next_action(self):
        state = {'current': True}
        def after(name):
            state['current'] = False
        result = self.run_task(('screenshot', {}), ('click', {'x': 1, 'y': 1}), current=lambda: state['current'], after=after)
        self.assertEqual(result['code'], 'run_cancelled')
        self.assertEqual([c[0] for c in self.bridge.calls], ['desktop_observe', 'desktop_observe'])
        self.assertTrue(self.session.cancelled_seen)
        self.assertEqual([event['subtype'] for event in self.finished], ['cancelled'], 'what it used is counted once')
        result = self.run_task(('screenshot', {}), current=lambda: False)
        self.assertEqual((result['code'], self.factory_calls, self.bridge.calls, self.finished), ('run_cancelled', [], [], []))

    def test_sub_run_session_has_no_harness_tools_and_an_empty_workspace_of_its_own(self):
        import tempfile
        from character_agent.harness.cli_transports import ClaudeConfig, CodexConfig
        from character_agent.engine import Engine
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        enable = patch('character_agent.engine.plugins.on', return_value=True)
        for backend, check in (('pi', None), ('codex', CodexConfig), ('claude', ClaudeConfig)):
            with self.subTest(backend=backend):
                harness = Mock()
                engine = Mock(session_factory_override=None, state_dir=Path(tmp.name))
                engine._model.return_value = 'model'
                engine.settings.workspace.return_value = '/shared'
                config = {'backend': backend, 'auth_source': 'existing_login', 'runtime_source': 'local', 'web_access': 'off', 'approval_mode': 'auto'}
                with enable, patch.dict('character_agent.engine.HARNESSES', {backend: harness}):
                    Engine._session_factory(engine, ['tool'], config, 'desktop-task-x',
                                                              native_tools=False, private_workspace=True)
                common = harness.session.call_args.args[2]
                self.assertFalse(common['native_tools'])
                if check is not None:
                    check(**common, cli_path=str(Path(tmp.name, backend)), auth_mode='existing_login')
                workspace = Path(common['workspace_dir'])
                self.assertEqual(workspace.parent, Path(tmp.name, 'character-agent', 'runner', backend, 'jobs', 'desktop-task-x'))
                self.assertEqual(list(workspace.iterdir()), [])
                if sys.platform != 'win32':
                    self.assertEqual(workspace.stat().st_mode & 0o777, 0o700)
