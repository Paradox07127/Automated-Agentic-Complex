"""The kernel session and desktop bridge are scripted fakes; no model or desktop input is used."""
import base64
import importlib
import json
from pathlib import Path
import sys
import struct
import zlib
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tool_gateway.registry import BUILTIN, REGISTRY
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


class Transport(Session):
    """Answers each tool as the harness transport does: a run already cancelled when the tool returns gets run_cancelled."""
    def stream(self, prompt, *, system_prompt, history, cancelled, tool_handler, run_id=None):
        def answered(name, args):
            result = tool_handler(name, args)
            return {'error': 'run_cancelled'} if cancelled() else result
        return super().stream(prompt, system_prompt=system_prompt, history=history, cancelled=cancelled,
                              tool_handler=answered)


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

    def test_product_tool_registered_for_character_actions_only(self):
        spec = BUILTIN['desktop_task']
        self.assertEqual((spec.family, spec.effect, spec.grant, spec.receipt),
                         ('desktop', 'desktop_input', 'native_panel', True))
        self.assertEqual(spec.callers, frozenset({'character'}))
        from tool_gateway.computer_use import DESKTOP_TASK_TOOL
        self.assertEqual(DESKTOP_TASK_TOOL['input_schema']['required'], ['target', 'goal'])
        self.assertNotIn('cost', DESKTOP_TASK_TOOL['description'])
        self.assertIsNone(REGISTRY.offer('actions', [DESKTOP_TASK_TOOL]).refusal('desktop_task'))
        for mode in ('read_only', 'background', 'embodied_only'):
            self.assertEqual(REGISTRY.offer(mode, [DESKTOP_TASK_TOOL]).refusal('desktop_task')['error']['code'], 'tool_not_allowed_in_mode')
        self.assertNotIn('desktop_task', [t['name'] for t in REGISTRY.mcp_tools('own_session')])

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

    def test_done_answers_the_model_with_the_tasks_end_not_a_cancelled_run(self):
        result = self.run_task(('screenshot', {}), ('done', {'result': 'The tab is open.'}), kernel=Transport)
        self.assertEqual((result['code'], result['result']), ('completed', 'The tab is open.'))
        self.assertEqual(self.session.results[-1], ('done', {'ok': True}))

    def test_done_seen_by_the_stream_s_cancel_check_halfway_through_its_answer_is_no_error(self):
        errors = []
        class Checking(Session):
            """Calls the stream's cancelled() before every bytecode of the done call, as the stream thread may."""
            def stream(self, prompt, *, system_prompt, history, cancelled, tool_handler, run_id=None):
                def check(code, offset):
                    try:
                        cancelled()
                    except Exception as error:
                        errors.append(error)
                monitoring = sys.monitoring
                monitoring.use_tool_id(monitoring.DEBUGGER_ID, 'done race')
                monitoring.register_callback(monitoring.DEBUGGER_ID, monitoring.events.INSTRUCTION, check)
                def handler(name, args):
                    if name != 'done':
                        return tool_handler(name, args)
                    monitoring.set_local_events(monitoring.DEBUGGER_ID, tool_handler.__code__, monitoring.events.INSTRUCTION)
                    try:
                        return tool_handler(name, args)
                    finally:
                        monitoring.set_local_events(monitoring.DEBUGGER_ID, tool_handler.__code__, 0)
                try:
                    yield from super().stream(prompt, system_prompt=system_prompt, history=history, cancelled=cancelled,
                                              tool_handler=handler)
                finally:
                    monitoring.register_callback(monitoring.DEBUGGER_ID, monitoring.events.INSTRUCTION, None)
                    monitoring.free_tool_id(monitoring.DEBUGGER_ID)
        result = self.run_task(('done', {'result': 'The tab is open.'}), kernel=Checking)
        self.assertEqual((result['code'], errors), ('completed', []))

    def test_a_kernel_that_goes_on_after_done_is_cut_shortly_after(self):
        with patch.object(self.module(), 'DONE_LINGER', 0.05):
            result = self.run_task(('screenshot', {}), ('done', {'result': 'The tab is open.'}), loop=True, kernel=Transport)
        self.assertEqual((result['code'], result['result']), ('completed', 'The tab is open.'))
        self.assertTrue(self.session.cancelled_seen, 'done must end the kernel turn')
        self.assertEqual(self.session.results[1], ('done', {'ok': True}))
        self.assertEqual([c[0] for c in self.bridge.calls], ['desktop_observe', 'desktop_observe'])

    def test_type_and_scroll_map_to_bridge_actions(self):
        result = self.run_task(('screenshot', {}), ('type', {'element_id': 'e1', 'text': 'hello'}), ('screenshot', {}),
                               ('scroll', {'x': 200, 'y': 300, 'direction': 'down', 'amount': 2}), text='Scrolled.')
        self.assertEqual((result['code'], result['result']), ('completed', 'Scrolled.'))
        acts = [c[1] for c in self.bridge.calls if c[0] == 'desktop_act']
        self.assertEqual(acts, [{'snapshot_id': 's2', 'action': 'type', 'element_id': 'e1', 'text': 'hello'},
                                {'snapshot_id': 's4', 'action': 'scroll', 'x': 100, 'y': 150, 'delta_y': -80}])

    def test_click_and_scroll_at_a_control_act_at_its_center_from_the_snapshot_table(self):
        self.run_task(('screenshot', {}), ('click', {'element_id': 'e1'}), ('screenshot', {}),
                      ('scroll', {'element_id': 'e0', 'direction': 'up', 'amount': 1}), ('done', {'result': 'ok'}))
        acts = [c[1] for c in self.bridge.calls if c[0] == 'desktop_act']
        self.assertEqual(acts, [{'snapshot_id': 's2', 'action': 'click', 'x': 150, 'y': 70},
                                {'snapshot_id': 's4', 'action': 'scroll', 'x': 60, 'y': 35, 'delta_y': 40}])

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

    def test_the_run_starts_with_the_window_read_and_only_an_action_at_a_point_needs_a_screenshot(self):
        result = self.run_task(('press', {'element_id': 'e0'}), ('click', {'x': 1, 'y': 1}), ('screenshot', {}),
                               ('click', {'x': 1, 'y': 1}), ('done', {'result': 'x'}))
        self.assertEqual(result['code'], 'completed')
        self.assertEqual([r[1].get('error', {}).get('code') for r in self.session.results],
                         [None, 'screenshot_required', None, None, None])
        self.assertEqual([c[0] for c in self.bridge.calls], ['desktop_observe', 'desktop_act', 'desktop_observe', 'desktop_act'])
        self.assertEqual(self.bridge.calls[0][1], {'target': TARGET, 'include_text': True, 'fresh': True})
        self.assertEqual(self.bridge.calls[1][1], {'snapshot_id': 's1', 'action': 'press', 'element_id': 'e0'})
        self.assertEqual(self.session.prompt, 'Open the tab\n\n<window>\napp test.app | window 7 | snapshot s1 | focused e1 | '
                                              'pointer none | truncated no | diff no\ne0 button\n\te1 text field\n</window>')

    def test_each_call_tells_the_lease_every_snapshot_the_run_has_seen(self):
        self.run_task(('screenshot', {}), ('click', {'x': 1, 'y': 1}), ('screenshot', {}), ('done', {'result': 'x'}))
        seen = [c[2].get('seen') for c in self.bridge.calls]
        self.assertEqual(len(seen), 4)
        self.assertTrue(all(s is seen[0] for s in seen), 'one record for the run')
        self.assertEqual(seen[0], {'s1', 's2', 's3', 's4'}, "the start read, the screenshots and the act's settled window")

    def test_an_action_returns_the_settled_window_and_the_next_action_goes_on_it_without_another_observe(self):
        result = self.run_task(('screenshot', {}), ('click', {'x': 1, 'y': 1}), ('press', {'element_id': 'e0'}),
                               ('click', {'element_id': 'e1'}), ('done', {'result': 'Done.'}))
        self.assertEqual(result['code'], 'completed')
        self.assertEqual([c[0] for c in self.bridge.calls],
                         ['desktop_observe', 'desktop_observe', 'desktop_act', 'desktop_act', 'desktop_act'])
        acts = [c[1] for c in self.bridge.calls[2:]]
        self.assertEqual([a['snapshot_id'] for a in acts], ['s2', 's3', 's4'])
        self.assertEqual(acts[2], {'snapshot_id': 's4', 'action': 'click', 'x': 150, 'y': 70})
        self.assertEqual(self.session.results[1][1], {'content': [{'type': 'text', 'text':
            'effect unverifiable\napp test.app | window 7 | snapshot s3 | focused e1 | pointer none | truncated no | diff yes\n'
            '~\t1 text field'}]})

    def test_a_point_is_taken_only_against_the_screenshot_of_the_latest_snapshot(self):
        result = self.run_task(('screenshot', {}), ('press', {'element_id': 'e0'}), ('click', {'x': 400, 'y': 150}),
                               ('screenshot', {}), ('click', {'x': 400, 'y': 150}), ('done', {'result': 'x'}))
        self.assertEqual(result['code'], 'completed')
        self.assertEqual(self.session.results[2][1]['error']['code'], 'screenshot_required',
                         "the act's settled window comes without an image")
        self.assertEqual([c[0] for c in self.bridge.calls],
                         ['desktop_observe', 'desktop_observe', 'desktop_act', 'desktop_observe', 'desktop_act'])
        self.assertEqual(self.bridge.calls[4][1], {'snapshot_id': 's4', 'action': 'click', 'x': 200, 'y': 75})

    def test_the_user_s_own_input_comes_back_as_the_window_now_and_the_run_goes_on(self):
        bridge = Bridge()
        bridge.acted = {'user_acted': True, 'mode': 'full', 'tree': 'e0 button\n\te1 text field Value: hi',
                        'image': {'mime_type': 'image/png', 'data': bridge.image}}
        result = self.run_task(('screenshot', {}), ('type', {'element_id': 'e1', 'text': 'hi'}), ('press', {'element_id': 'e0'}),
                               ('done', {'result': 'The user typed it; sent.'}), bridge=bridge)
        self.assertEqual((result['code'], result['actions']), ('completed', 3))
        self.assertEqual([c[0] for c in bridge.calls], ['desktop_observe', 'desktop_observe', 'desktop_act', 'desktop_act'])
        self.assertEqual(bridge.calls[3][1]['snapshot_id'], 's3', 'the next action goes on the window read after the user')
        content = self.session.results[1][1]['content']
        self.assertTrue(content[0]['text'].startswith('screenshot 800x600 pixels\neffect unverifiable\n'
                                                      'user_acted yes: The user just used their own mouse or keyboard'))
        self.assertEqual(content[1], {'type': 'image', 'mimeType': 'image/png', 'data': bridge.image})
        self.assertEqual(self.trace[1], {'member': 'type', 'count': 2, 'code': 'ok'})
        self.assertIn('user_acted', self.module().SYSTEM)

    def test_three_takeovers_in_a_row_end_the_run_and_an_ordinary_action_starts_the_count_again(self):
        bridge = Bridge()
        bridge.acted = {'user_acted': True}
        click = ('click', {'element_id': 'e0'})
        result = self.run_task(('screenshot', {}), click, click, click, click, bridge=bridge)
        self.assertEqual((result['code'], result['actions']), ('user_acted', 4))
        self.assertIn('mouse or keyboard', result['result'])
        self.assertEqual(sum(1 for c in bridge.calls if c[0] == 'desktop_act'), self.module().USER_ACTED_MAX)
        def after(name):
            bridge.acted = {} if len(self.session.results) == 3 else {'user_acted': True}
        result = self.run_task(('screenshot', {}), click, click, click, click, click, ('done', {'result': 'ok'}), bridge=bridge,
                               after=after)
        self.assertEqual(result['code'], 'completed')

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

    def test_wall_time_limit(self):
        with patch.object(self.module(), 'MAX_SECONDS', 0):
            result = self.run_task(('screenshot', {}))
        self.assertEqual((result['code'], self.bridge.calls), ('timeout', []))

    def test_a_feature_that_is_off_stops_without_retry(self):
        bridge = Bridge(); bridge.error = 'disabled'
        result = self.run_task(('screenshot', {}), ('screenshot', {}), bridge=bridge)
        self.assertEqual(result['code'], 'disabled')
        self.assertEqual(len(bridge.calls), 1)
        self.assertNotIn(bridge.image, json.dumps(result))

    def test_invalid_or_unsupported_input_returns_recoverable_error_and_continues(self):
        for name, args in (('click', {'x': 800, 'y': 0}), ('click', {'x': True, 'y': 1}),
                           ('scroll', {'x': 1, 'y': 1, 'direction': 'left', 'amount': 2}),
                           ('type', {'element_id': 'e9', 'text': 'x'}), ('key', {'key': 'enter'}),
                           ('key', {'key': 'a', 'modifiers': ['win']}), ('key', {'key': 'return', 'element_id': 'e9'}),
                           ('drag', {'x': 1, 'y': 1}), ('drag', {'x': 1, 'y': 1, 'to_x': 900, 'to_y': 1}),
                           ('select', {'element_id': 'e1'}), ('select', {'element_id': 'e1', 'text': 'a', 'start': 0, 'length': 1}),
                           ('select', {'element_id': 'e9', 'text': 'a'}), ('insert_text', {'text': ''}),
                           ('right_click', {}), ('double_click', {'element_id': 'e9'}),
                           ('click', {'element_id': 'e9'}), ('click', {'element_id': 'e1', 'x': 1, 'y': 1}), ('click', {})):
            with self.subTest(name=name, args=args):
                result = self.run_task(('screenshot', {}), (name, args), ('click', {'x': 1, 'y': 1}),
                                       ('done', {'result': 'ok'}))
                self.assertEqual(result['code'], 'completed')
                self.assertEqual(self.session.results[1][1]['error']['code'], 'invalid_action')
                self.assertEqual(sum(1 for c in self.bridge.calls if c[0] == 'desktop_act'), 1)
        for args in ({'target': TARGET, 'goal': ''}, {'target': TARGET, 'goal': 'x', 'max_actions': True},
                     {'target': {}, 'goal': 'x'}, {'target': TARGET, 'goal': 'x', 'extra': 1}):
            self.assertEqual(self.run_task(args=args)['code'], 'invalid_arguments')

    def test_press_maps_to_bridge_action(self):
        result = self.run_task(('screenshot', {}), ('press', {'element_id': 'e0'}), ('done', {'result': 'Pressed.'}))
        self.assertEqual((result['code'], result['result']), ('completed', 'Pressed.'))
        acts = [c[1] for c in self.bridge.calls if c[0] == 'desktop_act']
        self.assertEqual(acts, [{'snapshot_id': 's2', 'action': 'press', 'element_id': 'e0'}])

    def test_press_on_a_control_without_press_action_is_recoverable(self):
        result = self.run_task(('screenshot', {}), ('press', {'element_id': 'e1'}), ('press', {'element_id': 'e0'}),
                               ('done', {'result': 'Pressed.'}))
        self.assertEqual(result['code'], 'completed')
        self.assertEqual(self.session.results[1][1]['error']['code'], 'invalid_action')
        self.assertEqual([c[1].get('element_id') for c in self.bridge.calls if c[0] == 'desktop_act'], ['e0'])

    def test_an_action_the_executor_refuses_goes_back_to_the_model_with_its_reason(self):
        class Refusing(Bridge):
            def __call__(self, name, args, **kwargs):
                if name == 'desktop_act' and not any(c[0] == 'desktop_act' for c in self.calls):
                    self.calls.append((name, args, kwargs))
                    return {'error': {'code': 'action_refused', 'retryable': False, 'message': 'click it first'}}
                return super().__call__(name, args, **kwargs)
        result = self.run_task(('screenshot', {}), ('click', {'x': 1, 'y': 1}), ('click', {'x': 1, 'y': 1}),
                               ('done', {'result': 'Clicked.'}), bridge=Refusing())
        self.assertEqual((result['code'], result['result']), ('completed', 'Clicked.'))
        self.assertEqual(self.session.results[1][1]['error'], {'code': 'action_refused', 'message': 'click it first'})

    def test_stale_snapshot_after_continue_asks_for_a_new_screenshot(self):
        class Paused(Bridge):
            def __call__(self, name, args, **kwargs):
                if name == 'desktop_act' and not any(c[0] == 'desktop_act' for c in self.calls):
                    self.calls.append((name, args, kwargs))
                    return {'error': {'code': 'stale_snapshot', 'retryable': False}}
                return super().__call__(name, args, **kwargs)
        result = self.run_task(('screenshot', {}), ('click', {'x': 1, 'y': 1}), ('screenshot', {}),
                               ('click', {'x': 1, 'y': 1}), ('done', {'result': 'Clicked.'}), bridge=Paused())
        self.assertEqual((result['code'], result['result']), ('completed', 'Clicked.'))
        self.assertEqual(self.session.results[1][1]['error']['code'], 'screenshot_required')
        self.assertEqual([c[0] for c in self.bridge.calls],
                         ['desktop_observe', 'desktop_observe', 'desktop_act', 'desktop_observe', 'desktop_act'])

    def test_success_without_a_result_is_incomplete(self):
        result = self.run_task(('screenshot', {}), ('done', {}))
        self.assertEqual(self.session.results[1][1]['error']['code'], 'invalid_action')
        self.assertEqual((result['code'], 'result' in result), ('kernel_incomplete', False))

    def test_effect_is_not_executed_until_an_action_reaches_the_bridge(self):
        for script in ((), (('screenshot', {}), ('done', {'result': 'It asks to sign in.'})),
                       (('screenshot', {}), ('click', {'x': 1, 'y': 1}), ('done', {'result': 'x'}))):
            with self.subTest(script=script):
                result = self.run_task(*script)
                self.assertEqual(result['effect'], 'unverifiable' if len(script) == 3 else 'not_executed')
        self.assertEqual(self.run_task(args={'target': TARGET, 'goal': ''})['effect'], 'not_executed')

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

    def test_kernel_ending_without_done_or_success(self):
        session = Session([])
        session.stream = Mock(side_effect=RuntimeError('runner_disconnected'))
        result = self.module().run_desktop_task(Bridge(), {'target': TARGET, 'goal': 'x'}, config=CONFIG,
            session_factory=lambda d, c: session, is_current=lambda: True)
        self.assertEqual(result['code'], 'kernel_failed')
        self.assertTrue(session.closed)

    def test_offered_for_image_kernels_with_an_enabled_bridge(self):
        module = self.module()
        from tool_gateway.computer_use import ComputerControlConfig
        bridge = ComputerControlConfig('/unused')
        cases = [({'backend': 'codex', 'auth_source': 'existing_login'}, None, True, True, True),
                 ({'backend': 'claude', 'auth_source': 'existing_login'}, None, True, True, True),
                 ({'backend': 'pi', 'auth_source': 'api_key'}, None, True, True, True),
                 ({'backend': 'acp', 'auth_source': 'existing_login'}, {'promptCapabilities': {'image': True}}, True, True, True),
                 ({'backend': 'acp', 'auth_source': 'existing_login'}, {'promptCapabilities': {'image': False}}, True, True, False),
                 ({'backend': 'acp', 'auth_source': 'existing_login'}, None, True, True, False),
                 ({'backend': 'codex', 'auth_source': 'existing_login'}, None, False, True, False),
                 ({'backend': 'codex', 'auth_source': 'existing_login'}, None, True, False, False)]
        for config, capabilities, enabled, present, expected in cases:
            with self.subTest(config=config, capabilities=capabilities, enabled=enabled, present=present), \
                 patch('tool_gateway.desktop.status', return_value={'enabled': enabled}):
                ready = module.available(config, bridge if present else None, capabilities)
                names = [t['name'] for t in REGISTRY.native_definitions(desktop=present, act=True, desktop_task=ready)]
                self.assertEqual('desktop_task' in names, expected)

    def test_internal_images_use_same_lease_with_bounded_nonwaiting_call(self):
        from tool_gateway.desktop import DesktopLeases
        lease = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        fake = Bridge()
        with patch('tool_gateway.desktop.ComputerControlClient') as client:
            def call(name, args, **kwargs):
                self.assertEqual(set(kwargs), {'timeout'})
                self.assertLessEqual(kwargs['timeout'], 3)
                return fake(name, args)
            client.return_value.timeout = 195
            client.return_value.call.side_effect = call
            client.return_value.session_id = 'character:run'
            key = SessionKey('character', 'run', None)
            result = lease.computer_call(key, 'desktop_observe', {'target': TARGET, 'include_image': True}, timeout=3)
        self.assertEqual(result['image']['data'], fake.image)
        self.assertEqual(lease.held(), {'run': 'character:run'})

    def test_runtime_report_asks_the_bridge_on_the_computer_route(self):
        from character_agent.integration import CharacterAgentController
        from character_agent.services.settings import RuntimeSettings
        bridge = object()
        config = {'backend': 'codex', 'auth_source': 'existing_login', 'effort': None, 'routes': {}}
        controller = SimpleNamespace(server=SimpleNamespace(computer_control=bridge), _acp_probes={})
        controller._can_run_desktop_task = lambda c, b: CharacterAgentController._can_run_desktop_task(controller, c, b)
        with patch('tool_gateway.computer_toolset.available', return_value=('act', 'guide')) as available:
            self.assertEqual(CharacterAgentController._desktop_task_modes(controller, config), ('act', 'guide'))
        available.assert_called_once_with(RuntimeSettings.route(config, 'computer'), bridge, None)
        controller.server.computer_control = None
        self.assertEqual(CharacterAgentController._desktop_task_modes(controller, config), ())

    def test_live_request_uses_the_character_route_and_points_before_a_window_scoped_click(self):
        from character.guide import Guide
        from character_agent.integration import CharacterAgentController
        from infra import plugins
        from live.desktop import DesktopStep, command
        from tool_gateway.gateway import ToolGateway

        bridge, order = Bridge(), []
        guide = Guide(lambda event, data: None)
        guide.on_change(lambda place: order.append('point') if place and place.get('act') else None)

        def call(name, args, **kw):
            if name == 'desktop_status':
                return {'enabled': True, 'reading': True}
            if name == 'desktop_act':
                order.append('act')
            return bridge(name, args, **kw)

        client = SimpleNamespace(call=call, timeout=5, snapshot=lambda _: bridge.window(),
                                 config=object(), session_id='fixture')
        controller = object.__new__(CharacterAgentController)
        controller.server = SimpleNamespace(guide=guide, computer_control=client.config)
        controller.runtime = None
        controller.settings = SimpleNamespace(snapshot=lambda: {**CONFIG, 'effort': None, 'routes': {}})
        controller.tools = ToolGateway(Mock(), computer_control=lambda: client.config)
        kernel = Session([('screenshot', {}), ('click', {'x': 400, 'y': 150}), ('screenshot', {}),
                          ('done', {'result': 'Inspect the visible result.'})])
        controller._session_factory = Mock(return_value=kernel)
        with patch.dict(plugins.resolved, computer_use=True), \
                patch('tool_gateway.desktop.ComputerControlClient', return_value=client), \
                patch('tool_gateway.desktop.revoke_session'):
            step = DesktopStep(controller, TARGET, *command('帮我操作，打开标签页'))
            self.assertEqual(step.run(), 'check_visible_result')
        self.assertEqual(order, ['point', 'act'])
        self.assertEqual(bridge.calls[0][1]['target'], TARGET)
        self.assertEqual(bridge.calls[2][1], {'snapshot_id': 's2', 'action': 'click', 'x': 200, 'y': 75})
        self.assertEqual(bridge.calls[-1][0], 'desktop_observe')
        self.assertTrue(kernel.closed)

    def test_controller_runs_task_on_the_computer_route_config(self):
        from character_agent.integration import CharacterAgentController
        from character_agent.services.settings import RuntimeSettings
        config = {'backend': 'codex', 'auth_source': 'existing_login', 'effort': None, 'routes': {}}
        routed = RuntimeSettings.route(config, 'computer')
        tools, bridge = MagicMock(), object()
        controller = SimpleNamespace(settings=SimpleNamespace(snapshot=lambda: config), tools=tools,
            server=SimpleNamespace(computer_control=bridge, guide=Mock()),
            _acp_probes={}, _session_factory=Mock(return_value='session'))
        controller._can_run_desktop_task = lambda c, b: CharacterAgentController._can_run_desktop_task(controller, c, b)
        args = {'target': TARGET, 'goal': 'look'}
        with patch('tool_gateway.computer_toolset.available', return_value=('act', 'guide')) as available, \
             patch('tool_gateway.computer_toolset.run_desktop_task', return_value={'code': 'completed'}) as run:
            value = CharacterAgentController._native(controller, 'desktop_task', args, run_id='run', is_current=lambda: True)
            self.assertEqual(value, {'code': 'completed'})
            tools.desktop.task.assert_called_once_with('run')  # the user's next turn ends it (DesktopLeases.end_tasks)
            available.assert_called_once_with(routed, bridge, None)
            self.assertEqual(run.call_args.kwargs['config'], routed)
            self.assertNotIn('api_key', run.call_args.kwargs)
            run.call_args.args[0]('desktop_observe', {'target': TARGET}, timeout=2)
            self.assertEqual(tools.desktop.computer_call.call_args.args[:2], (SessionKey('character', 'run', None), 'desktop_observe'))
            available.return_value = ('guide',)
            self.assertEqual(CharacterAgentController._native(controller, 'desktop_task', args,
                run_id='run', is_current=lambda: True), {'error': {'code': 'desktop_task_unavailable'}})
            self.assertEqual(CharacterAgentController._native(controller, 'desktop_task', {**args, 'mode': 'guide'},
                run_id='run', is_current=lambda: True), {'code': 'completed'})
            run.call_args.kwargs['clear']()
            controller.server.guide.clear.assert_called_once_with('guide_end')
            available.return_value = ()
            self.assertEqual(CharacterAgentController._native(controller, 'desktop_task', {**args, 'mode': 'guide'},
                run_id='run', is_current=lambda: True), {'error': {'code': 'desktop_task_unavailable'}})
            self.assertEqual(run.call_count, 2)

    def test_acp_readiness_reads_the_probed_prompt_capabilities(self):
        from character_agent.integration import CharacterAgentController
        capabilities = {'promptCapabilities': {'image': True}}
        controller = SimpleNamespace(_acp_probes={'gemini': {'ok': True, 'capabilities': capabilities}},
                                     _acp_error=lambda *args: None)
        with patch('tool_gateway.computer_toolset.available', return_value=True) as available:
            CharacterAgentController._can_run_desktop_task(controller, {'backend': 'acp', 'acp_agent': 'gemini'}, 'bridge')
            CharacterAgentController._can_run_desktop_task(controller, {'backend': 'acp', 'acp_agent': 'other'}, 'bridge')
        self.assertEqual([c.args[2] for c in available.call_args_list], [capabilities, None])

    def test_offered_on_a_computer_route_for_any_image_capable_acp_agent(self):
        from character_agent.integration import CharacterAgentController
        capabilities = {'promptCapabilities': {'image': True}}
        agents = [{'id': agent, 'name': agent, 'source': 'local', 'command': ['/synthetic/' + agent, 'acp']}
                  for agent in ('goose', 'opencode')]
        controller = SimpleNamespace(_acp_probes={agent['id']: {'ok': True, 'capabilities': capabilities}
                                                  for agent in agents}, _acp_logins={})
        controller._acp_error = lambda *args: CharacterAgentController._acp_error(controller, *args)
        config = {'backend': 'acp', 'acp_launcher': 'local', 'acp_agent': 'goose'}
        with patch('character_agent.harness.acp_agents.find_local', return_value=agents), \
             patch('tool_gateway.desktop.status', return_value={'enabled': True}):
            self.assertEqual(CharacterAgentController._can_run_desktop_task(controller, config, 'bridge'), ('act',))
            self.assertEqual(CharacterAgentController._can_run_desktop_task(controller, {**config, 'acp_agent': 'opencode'},
                                                                            'bridge'), ('act',))

    def test_task_run_end_releases_even_a_conversation_lease(self):
        from tool_gateway.desktop import DesktopLeases
        lease = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        key = SessionKey('character', 'run', 'conversation')
        lease.enter(key)
        with patch('tool_gateway.desktop.ComputerControlClient') as client, patch.object(lease, '_revoke') as revoke:
            client.return_value.call.return_value = {'enabled': True}
            lease.computer_call(key, 'desktop_status', {}, timeout=2)
            lease.release('run', 'run_end')
            self.assertEqual(revoke.call_count, 1, 'desktop_task must not retain the lease past run_end')
            self.assertEqual(lease.held(), {})
        lease.release_all('shutdown')
