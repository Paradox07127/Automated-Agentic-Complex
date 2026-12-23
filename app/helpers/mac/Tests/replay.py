"""Replays the C12 fixtures against the macOS ac-helper and checks every answer.

Usage: python3 -I app/helpers/mac/Tests/replay.py [--exe PATH]   (after swift build -c release in app/helpers/mac)

The session, bad-fixture and edge-case checks are the Windows helper's (app/helpers/windows/tests/replay.py,
imported); this file holds the macOS replay of examples/ok-*.ndjson and its answer checks:
- every ok-*.ndjson is replayed, ok-windows-helper.ndjson too: its ops either succeed (permissions.status) or answer
  unsupported, so the session stays valid on macOS; permissions.request and terminal.focus are left out (NOT_SENT);
- the requests are aimed so that nothing on this Mac changes and no other program's window is read: apps.activate
  names a process without an interface (the replay) or an app id nobody has, so it activates nothing;
  windows.at_point with titles and ax.hit_chain look off every screen; every other ax.* op names the replay, which has
  no window; attention.sample reads no titles; browser.front_tab names an app id nobody has; clipboard.read reads a
  private pasteboard (AC_HELPER_PASTEBOARD), never the user's clipboard; capture.window and ocr.recognize name a window
  nobody has; speech.fetch names a locale SpeechTranscriber lacks, so no speech assets are downloaded; every helper records a synthetic tone in place of the microphone (AC_HELPER_MIC_SYNTHETIC); ptt.register takes right_option or a combo nobody uses, never the fixtures';
- the AX ops and input.watch answer permission_denied when the helper lacks the Accessibility grant (read first with
  permissions.status), and otherwise succeed or answer one of their own errors; the screen and right_option ops follow
  the Screen Recording and Input Monitoring grants the same way;
- params checks, the absent-process and no-grant paths (the AC_HELPER_*_DENIED switches), cancel next to an AX request,
  the watches on and off, the media checks (one window captured at 64 px and dropped after its size and format are
  checked, mic.start twice, mic.stop twice, the same combo twice and a combo another helper holds), mic.silence after
  the tone stops (AC_HELPER_MIC_TONE_SECONDS) and without it;
- stream.start and stream.stop on the replay's own window: frames after the answer, a change, none after the stop,
  stream.ended once the window closes; stream.start of the fixtures names a window nobody has, desktop.start a display;
- each watch's first event follows its answer (AC_HELPER_WATCH_PROBE); ptt.typed comes inside a right_option hold
  (AC_HELPER_PTT_PROBE, a scripted key state) and speech.download before speech.fetch's answer (AC_HELPER_DOWNLOAD_PROBE);
- control.listen and control.respond over a socket in a temporary directory the replay connects to itself, and
  control.observe, control.act and control.read on the replay's own window (ac-helper-testwindow, a panel that never
  takes focus) under AC_HELPER_INPUT_RECORD, so that no input is posted; ax.watch's watch ids, reads at subscription,
  text, keys and window on the same window, whose app reports its text field as the focus without taking the keyboard;
  ax.window_text's one read of it, and ax.watch and ax.window_text also while that window's app is stopped (SIGSTOP), so
  that its AX messages time out;
- input.watch's `own` of a click without control.act's marker that the replay window posts on its own empty area, bare and
  under a transparent window that lets clicks through (the window's `cover`), the pointer put back after it.
Events may arrive between answers (input.activity while the user types); they stay in the transcript validate.check
reads. Opens no window but its own panel and asks for no permission; failure lines print result shapes, never what was read. Ends with `HELPER-MAC: <n> checks, <m> failed`; exits 1 when one failed.
"""
import argparse
import base64
import importlib.util
import json
import os
from pathlib import Path
import select
import signal
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
EXE = HERE.parent / '.build/release/ac-helper'
TEST_WINDOW = HERE.parent / '.build/release/ac-helper-testwindow'
ABSENT_APP = 'local.c12-replay.absent'


def load_windows_replay():
    spec = importlib.util.spec_from_file_location('c12_replay_win', REPO / 'app/helpers/windows/tests/replay.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


win = load_windows_replay()
SESSION, C12, PROTOCOL = win.SESSION, win.C12, win.PROTOCOL
IMPLEMENTED = {name for name, op in win.SPEC['ops'].items() if 'macos' in op['platforms']} - SESSION
# Never sent with params that pass: they may show a system prompt or bring a terminal to the front. The unit tests check
# them over fake system calls.
NOT_SENT = {'permissions.request', 'terminal.focus'}
EVENTS = {name for name, event in win.SPEC['events'].items() if 'macos' in event['platforms']}
NEEDS_AX = {'ax.focused', 'ax.dialog_buttons', 'ax.overlays', 'ax.hit_chain', 'ax.window_text', 'ax.window_tree', 'ax.selected_text',
            'ax.video_rect', 'ax.watch', 'input.watch', 'input.actions', 'control.observe'}
PERMISSION_STATES = {'granted', 'denied', 'notDetermined'}
OFF_SCREEN = {'x': -100000, 'y': -100000}
ABSENT_WINDOW = 2147483000
OCR_DEFAULTS = ['zh-Hans', 'en-US']
# A combo nobody uses, held for well under a second; command+space and the fixtures' others belong to the user.
REPLAY_COMBO = 'control+option+shift+command+f12'
COMBO_KEYS = {'space'} | set('abcdefghijklmnopqrstuvwxyz0123456789') | {f'f{k}' for k in range(1, 13)}
COMBO_MODIFIERS = {'command', 'cmd', 'option', 'alt', 'control', 'ctrl', 'shift'}
SYNTHETIC_RMS = 0.25 / 2 ** 0.5  # the synthetic tone's amplitude over the square root of 2
GRANTS = {}  # permissions.status as the replay's helpers see it
CONTROL_DIR = []  # the private directory of control.listen's endpoint, made by main()


def combo_ok(combo):
    """PushToTalk.parse in Python: right_option, or modifiers and one key."""
    *mods, key = combo.lower().split('+')
    return combo.lower() == 'right_option' or (key in COMBO_KEYS and all(m in COMBO_MODIFIERS for m in mods))


def granted(kind):
    return GRANTS.get(kind) == 'granted'


class Helper(win.Helper):
    """win.Helper whose request() skips the events before the answer; they stay in the transcript."""

    def __init__(self, exe):
        super().__init__(exe)
        self.recording = set()  # the mic.start sessions not stopped yet

    def events_named(self, name, wait):
        """The `name` events that arrived within `wait` seconds, as data dicts; other lines stay in the transcript."""
        seen, deadline = [], time.monotonic() + wait
        while (left := deadline - time.monotonic()) > 0:
            got = self.next_line(left)
            if got and json.loads(got).get('event') == name:
                seen.append(json.loads(got)['data'])
        return seen

    def request(self, message, timeout=None):
        line = json.dumps(message, ensure_ascii=False, separators=(',', ':'))
        self.transcript.append(line + '\n')
        self.send(line.encode('utf-8') + b'\n')
        return self.answer(timeout or win.SPEC['ops'].get(message.get('op'), {}).get('timeout_ms', 5000) / 1000 + 2)

    def answer(self, timeout):
        """The next line that is not an event, as a dict, or None when nothing came in time."""
        deadline = time.monotonic() + timeout
        while True:
            got = self.next_line(max(0.01, deadline - time.monotonic()))
            if not got:
                return None
            message = json.loads(got)
            if 'event' not in message:
                return message


def read_grants(exe):
    helper = Helper(exe)
    helper.request(win.HELLO)
    got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'permissions.status', 'params': {}}) or {}
    helper.exit_code()
    GRANTS.update(got.get('result', {}))
    return granted('accessibility')


def stops(op, params):
    return (op == 'ax.watch' and params.get('pid') is None) or (op in ('input.watch', 'input.actions') and not params.get('enabled'))


def act_params_error(params):
    """The error control.act answers from its params alone (Control.paramsProblem), or None."""
    action = params['action']
    if action in ('press', 'set_value', 'type', 'select') and 'element_id' not in params:
        return 'element_required'
    most = win.SPEC['ops']['control.act']['limits']['text_bytes']
    if action in ('set_value', 'type') and ('text' not in params or len(params['text'].encode('utf-8')) > most):
        return 'invalid_text'
    if action == 'insert_text' and not 0 < len(params.get('text', '').encode('utf-8')) <= most:
        return 'invalid_text'
    if action == 'key':
        if 'key' not in params or len(set(params.get('modifiers', []))) != len(params.get('modifiers', [])):
            return 'invalid_key'
        return 'action_refused' if win.refused_key(params, 'macos') else None
    if action == 'select':
        by_text, by_range = 'text' in params, 'start' in params or 'length' in params
        if by_text == by_range or (params['text'] == '' if by_text else not {'start', 'length'} <= set(params)):
            return 'invalid_range'
    if action in ('click', 'scroll', 'right_click', 'double_click', 'drag') and not ('x' in params and 'y' in params):
        return 'invalid_point'
    if action == 'drag' and not ('to_x' in params and 'to_y' in params):
        return 'invalid_point'
    if action == 'scroll' and 'delta_y' not in params:
        return 'invalid_scroll'
    return None


def wanted_error(op, params, trusted, helper=None):
    """The error code the aimed request must answer, or None when it must succeed (or, with the grant, may answer one of
    the op's own errors other than permission_denied). `helper.recording` holds the sessions mic.start opened."""
    if op == 'control.act':
        return act_params_error(params) or ('stale_snapshot' if trusted else 'permission_denied')
    if op == 'windows.nudge':
        return 'window_gone' if trusted else 'permission_denied'
    if op in NEEDS_AX and not trusted and not stops(op, params):
        return 'permission_denied'
    if op == 'control.observe':
        return 'permission_denied' if params.get('include_image') and not granted('screenRecording') else 'window_gone'
    if op == 'control.read':
        return 'stale_snapshot'  # the fixtures' snapshot ids are no snapshots of this helper
    if op == 'control.respond':
        return 'conn_gone'  # nothing connects to the fixture's endpoint
    if op == 'browser.front_tab':
        return 'process_gone'
    if op == 'speech.fetch':
        return 'locale_unsupported'
    if op == 'stream.start' and params.get('max_fps', 1) > 60:
        return 'bad_request'
    if op in ('capture.window', 'ocr.recognize', 'stream.start') and 'window_id' in params:
        return 'window_gone' if granted('screenRecording') else 'permission_denied'
    if op == 'desktop.start':
        return 'display_gone' if granted('screenRecording') else 'permission_denied'
    if op == 'ptt.register':
        if not combo_ok(params['combo']):
            return 'bad_hotkey'
        if params['combo'] == 'right_option' and not granted('inputMonitoring'):
            return 'permission_denied'
    if op == 'mic.stop' and helper is not None and params['session'] not in helper.recording:
        return 'not_recording'
    return None


def aim(request, helper):
    """The request with every pid, point and app id that could reach another program pointed away from it."""
    op, params = request['op'], dict(request['params'])
    if op == 'apps.activate':
        if 'pid' in params:
            # The replay has no interface, and its ancestors (a terminal, the gate's app) must not come to the front.
            params['pid'] = os.getpid()
            params.pop('ancestors', None)
        else:
            params['app_id'] = ABSENT_APP
    elif op == 'windows.nudge':
        params.update(pid=helper.proc.pid, window_id=2147483647)
    elif op == 'windows.at_point' and params.get('include_titles'):
        params['point'] = {'x': -100000, 'y': -100000}
    elif op == 'process.usage':
        params['pids'] = [helper.proc.pid, os.getpid()]
    elif op == 'system.usage':
        params['pids'] = [helper.proc.pid, 2147483647]
    elif op == 'ax.hit_chain':
        params['point'] = OFF_SCREEN
    elif op.startswith('ax.') and op != 'ax.overlays' and (op != 'ax.watch' or params.get('pid') is not None):
        params['pid'] = os.getpid()
    elif op == 'attention.sample':
        params.pop('include_titles', None)
    elif op == 'browser.front_tab':
        params['app_id'] = ABSENT_APP
    elif op in ('capture.window', 'ocr.recognize') and 'window_id' in params:
        params['window_id'] = ABSENT_WINDOW
    elif op == 'stream.start':
        params.update(pid=os.getpid(), window_id=ABSENT_WINDOW)
    elif op == 'desktop.start':
        params['displays'] = [ABSENT_WINDOW]  # no display has this id: nothing of the screen is captured
    elif op == 'mic.start':
        params['transcribe'] = False  # the synthetic tone, with no recognizer behind it
    elif op == 'speech.fetch':
        params['locale'] = 'xx-YY'  # SpeechTranscriber has none: nothing is downloaded
    elif op == 'ptt.register' and params['combo'] != 'right_option' and combo_ok(params['combo']):
        params['combo'] = REPLAY_COMBO
    elif op == 'control.observe':
        params.update(pid=os.getpid(), window_id=ABSENT_WINDOW)
    elif op == 'control.listen':
        params.update(endpoint=f'{CONTROL_DIR[0]}/fixture/cc.sock')
    return dict(request, params=params)


def shape(value):
    """A result with every string replaced by its length, for failure lines that must not print what was read."""
    if isinstance(value, dict):
        return {k: shape(v) for k, v in value.items()}
    if isinstance(value, list):
        return [shape(v) for v in value[:4]]
    return f'<str {len(value)}>' if isinstance(value, str) else value


def check_answer(checks, name, request, got, hello, helper, trusted):
    op, params = request['op'], request['params']
    code = got.get('error', {}).get('code')
    want = wanted_error(op, params, trusted, helper) if op in IMPLEMENTED else None
    if op == 'mic.start' and got.get('ok'):
        helper.recording.add(params['session'])
    elif op == 'mic.stop' and got.get('ok'):
        helper.recording.discard(params['session'])
    if want:
        checks.expect(code == want, f'{name} answers {want}', f'error {got.get("error")!r:.300}')
        return
    if op in NEEDS_AX and trusted and code is not None:
        allowed = set(win.SPEC['ops'][op]['errors']) - {'permission_denied'}
        checks.expect(code in allowed, f'{name} answers one of its own errors', f'error {got.get("error")!r:.300}')
        return
    if op in SESSION or op in IMPLEMENTED:
        if not checks.expect(got.get('ok') is True, f'{name} succeeds', f'error {got.get("error")!r:.300}'):
            return
    elif hello and op not in hello['ops']:
        checks.expect(got.get('error', {}).get('code') == 'unsupported', f'{name} is unsupported',
                      f'error {got.get("error")!r:.300}')
        return
    result = got.get('result', {})
    if op == 'hello':
        checks.expect(set(result.get('ops', [])) == SESSION | IMPLEMENTED, f'{name} lists the implemented ops',
                      f'ops {result.get("ops")}')
        checks.expect(result.get('platform') == 'macos' and result.get('pid') == helper.proc.pid
                      and set(result.get('events', [])) == EVENTS,
                      f'{name} is the macOS helper', f'platform {result.get("platform")}, pid {result.get("pid")}')
    elif op == 'screens.list':
        primary = [s for s in result.get('screens', []) if s['primary']]
        checks.expect(len(primary) == 1 and primary[0]['frame']['x'] == 0 and primary[0]['frame']['y'] == 0,
                      f'{name} has one primary screen at the origin', f'{len(primary)} primary')
    elif op == 'windows.list':
        windows = result.get('windows', [])
        checks.expect(all(w.get('layer') == 0 and 'title' not in w and 'app_name' not in w for w in windows),
                      f'{name} keeps layer 0 and reads no titles', f'{len(windows)} windows')
        checks.expect(all('app_id' in w for w in windows) and any(isinstance(w['app_id'], str) for w in windows),
                      f'{name} gives each window its app id', f'app ids {[w.get("app_id", "absent") for w in windows]!r:.200}')
    elif op == 'windows.at_point' and params.get('include_titles'):
        checks.expect(result.get('window') is None, f'{name} finds no window off every screen', 'a window')
    elif op == 'process.usage':
        usage = result.get('usage', [])
        pids = {u['pid'] for u in usage}
        checks.expect(pids == set(params['pids']) and all(u['cpu_time_ns'] > 0 and u['resident_bytes'] > 0 for u in usage),
                      f'{name} reads the helper and the replay', f'pids {sorted(pids)}')
    elif op == 'system.usage':
        usage = result.get('usage', [])
        gpu = result.get('gpu') or {}
        print(f'system.usage sample: {json.dumps(result)}')
        checks.expect({u['pid'] for u in usage} == {helper.proc.pid}
                      and all(u['cpu_time_ns'] > 0 and u['memory_bytes'] > 0 for u in usage)
                      and 0 < result['memory_used_bytes'] < result['memory_total_bytes']
                      and 0 < result['cpu_busy_ns'] < result['cpu_total_ns']
                      and (gpu.get('memory_used_bytes') is None or gpu['memory_used_bytes'] <= gpu['memory_total_bytes']),
                      f'{name} reads the machine and the helper\'s tree, the replay above it left out',
                      f'result {result!a:.300}')
    elif op == 'apps.activate':
        checks.expect(result == {'activated': False, 'pid': None}, f'{name} activates nothing', f'result {result}')
    elif op == 'apps.running':
        apps = result.get('apps', [])
        checks.expect(all(a.get('regular') is True for a in apps) and any(a.get('app_id') == 'com.apple.finder' for a in apps),
                      f'{name} lists regular apps, Finder among them', f'{len(apps)} apps')
    elif op == 'clipboard.read':
        checks.expect(result == {'items': [], 'concealed': False, 'truncated': False}, f'{name} reads the empty private pasteboard',
                      f'{len(result.get("items", []))} items')
    elif op == 'permissions.status':
        optional = ('speech', 'notifications')
        checks.expect({v for k, v in result.items() if k not in optional} <= PERMISSION_STATES
                      and all(result.get(k) in PERMISSION_STATES | {'notApplicable'} for k in optional),
                      f'{name} on macOS, speech and notifications among them', f'result {result}')
    elif op == 'workspace.watch':
        front = result.get('front_pid', 'absent')
        checks.expect(result.get('watching') == params['enabled'] and len(result) == 1 + params['enabled']
                      and (front is None or isinstance(front, int) if params['enabled'] else front == 'absent'),
                      f'{name} answers watching, and the front pid when turned on', f'keys {sorted(result)}')
    elif op in ('presence.watch', 'input.watch'):
        checks.expect(result == {'watching': params['enabled']}, f'{name} answers watching', f'result {result}')
    elif op == 'ax.watch':
        want = {'watching': params['pid'] is not None, 'pid': params['pid']}
        if 'watch_id' in params:
            want['watch_id'] = params['watch_id']
        if params['pid'] is not None:
            want.update(element=None, window=None)  # the replay has no AX tree
            if params.get('manual_accessibility'):
                want['manual_accessibility'] = result.get('manual_accessibility')
        subscribed = result.get('subscribed')
        if params['pid'] is not None:
            want['subscribed'] = subscribed
        valid = (subscribed is None if params['pid'] is None
                 else isinstance(subscribed, list) and set(subscribed) <= set(params['notifications']))
        checks.expect(result == want and valid and isinstance(result.get('manual_accessibility', False), bool),
                      f'{name} answers watching, the pid, its watch id and nothing read', f'result {shape(result)}')
    elif op == 'input.modifiers':
        checks.expect(set(result) == {'alt', 'shift', 'control', 'meta'} and all(isinstance(v, bool) for v in result.values()),
                      f'{name} reads four flags', f'result {result}')
    elif op == 'attention.sample':
        front = result.get('front') or {}
        checks.expect(set(result) == set(win.SPEC['ops'][op]['result']['required']) and abs(result.get('ts', 0) - time.time()) < 60
                      and isinstance(result.get('locked'), bool) and isinstance(result.get('secure_input'), bool)
                      and (result.get('input_counters') is not None) == bool(params.get('include_input'))
                      and (result.get('audio_clients') is None or params.get('include_audio'))
                      and 'title' not in (front.get('window') or {}) and 'focused_window_title' not in front,
                      f'{name} reads every field, the asked ones only, and no titles', f'result {shape(result)}')
        # macOS has no public reading of exclusive or presentation mode; a sample without the window list has none.
        checks.expect(result.get('screen_mode') in ((None,) if params.get('signals_only') or not result.get('front')
                                                    else ('windowed', 'fullscreen')),
                      f'{name} screen_mode is the front window\'s', f'screen_mode {result.get("screen_mode")!r}')
    elif op == 'ax.hit_chain':
        checks.expect(result == {'pid': None, 'chain': []}, f'{name} finds nothing off every screen', f'result {shape(result)}')
    elif op in ('ax.focused', 'ax.selected_text', 'ax.video_rect'):
        checks.expect(list(result.values()) == [None], f'{name} reads nothing of the replay', f'result {shape(result)}')
    elif op == 'ax.dialog_buttons':
        checks.expect(result == {'buttons': []}, f'{name} finds no dialog of the replay', f'result {shape(result)}')
    elif op == 'ax.window_text':
        checks.expect(result.get('matched') is False and result.get('nodes') == [] and result.get('text') == '',
                      f'{name} finds no window of the replay', f'result {shape(result)}')
    elif op == 'ocr.recognize':
        checks.expect(result == {'text': '', 'lines': [], 'languages': OCR_DEFAULTS},
                      f'{name} reads nothing in one pixel, in the default languages', f'result {shape(result)}')
    elif op == 'mic.start':
        checks.expect(result.get('session') == params['session'] and result.get('sample_rate') == 16000
                      and isinstance(result.get('locale'), str) and result.get('device', 'absent') is None,
                      f'{name} records the synthetic tone, no input', f'result {shape(result)}')
    elif op in ('mic.devices', 'audio.outputs'):
        devices = result.get('devices', [])
        checks.expect(all(d['id'] for d in devices) and len({d['id'] for d in devices}) == len(devices)
                      and sum(d['default'] for d in devices) <= 1, f'{name} lists devices by distinct ids, at most one default',
                      f'{len(devices)} devices')
    elif op == 'mic.stop':
        checks.expect(result.get('session') == params['session'] and result.get('text') == ''
                      and result.get('duration_ms', -1) >= 0, f'{name} answers without a transcript', f'result {shape(result)}')
    elif op == 'speech.model':
        checks.expect(result.get('state') in ('ready', 'missing', 'unsupported') and result.get('bytes') is None
                      and result.get('source') == 'apple', f'{name} answers the system\'s assets', f'result {result}')
    elif op == 'ptt.register':
        checks.expect(result == {'registered': True}, f'{name} registers', f'result {result}')
    elif op == 'ptt.unregister':
        checks.expect(isinstance(result.get('unregistered'), bool), f'{name} answers unregistered', f'result {result}')
    elif op == 'control.listen':
        checks.expect(result == {'endpoint': params['endpoint']}, f'{name} answers its endpoint', f'result {result}')
    elif op == 'stream.stop':
        checks.expect(result == {'stopped': False}, f'{name} finds no stream', f'result {result}')
    elif op == 'desktop.stop':
        checks.expect(result == {'stopped': False}, f'{name} finds no capture', f'result {result}')


def replay_ok(exe, checks, trusted):
    for path in sorted((C12 / 'examples').glob('ok-*.ndjson')):
        helper, hello = Helper(exe), None
        for request in win.requests_of(path):
            if request['op'] in NOT_SENT:
                continue
            request = aim(request, helper)
            name = f'{path.name} {request["id"]} {request["op"]}'
            got = helper.request(request)
            if not checks.expect(got is not None, name, 'no answer'):
                break
            if request['op'] == 'hello' and got.get('ok'):
                hello = got['result']
            check_answer(checks, name, request, got, hello, helper, trusted)
        code = helper.exit_code()
        checks.expect(code == 0, f'{path.name} exit', f'exit code {code}')
        problem = win.validate.check(helper.transcript, win.SPEC)
        checks.expect(problem is None, f'{path.name} validate.check', problem)


def dead_pid():
    child = subprocess.Popen(['/usr/bin/true'])
    child.wait()
    return child.pid


def session_checks(exe, checks, trusted):
    """Params checks, the absent-process path, cancel next to an AX read, the watches on and off."""
    me = os.getpid()
    # validate.check rejects these requests itself, so they get a session of their own.
    helper = Helper(exe)
    helper.request(win.HELLO)
    got = helper.request({'v': PROTOCOL, 'id': 99, 'op': 'cancel', 'params': {'target': 98}}) or {}
    checks.expect(got.get('result') == {'cancelled': False}, 'cancel of an id never sent', f'answer {got!r:.200}')
    for n, (op, params) in enumerate([
            ('ax.window_text', {'pid': me, 'level': 'page'}), ('ax.window_text', {'pid': me, 'level': 'window', 'window_bounds': {'x': 1}}),
            ('ax.watch', {'pid': me, 'notifications': ['bogus']}), ('ax.watch', {'pid': 0, 'notifications': []}),
            ('ax.hit_chain', {'point': {'x': 1}}), ('attention.sample', {'include_input': 'yes'}),
            ('input.watch', {'enabled': 1}), ('browser.front_tab', {'app_id': ''}), ('control.observe', {'pid': me}),
            ('control.observe', {'pid': me, 'window_id': 1}), ('control.observe', {'pid': me, 'window_id': 1, 'lifetime_ms': 999}),
            ('control.observe', {'pid': me, 'window_id': 1, 'lifetime_ms': 300001}),
            ('control.act', {'snapshot_id': 'o', 'action': 'paste'}), ('control.act', {'snapshot_id': 'o', 'action': 'scroll', 'delta_y': 1.5}),
            ('control.read', {'snapshot_id': '', 'element_id': 'e0'}), ('control.listen', {'endpoint': ''}),
            ('control.respond', {'conn': 0, 'response': {}}), ('control.respond', {'conn': 1, 'response': []})], start=100):
        got = helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}
        checks.expect(got.get('error', {}).get('code') == 'bad_request', f'{op} {json.dumps(params)} answers bad_request',
                      f'answer {got!r:.200}')
    checks.expect(helper.exit_code() == 0, 'bad params session exit', '')

    helper = Helper(exe)
    helper.request(win.HELLO)
    n = 1

    def ask(op, params):
        nonlocal n
        n += 1
        return helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}

    gone = dead_pid()
    want = 'process_gone' if trusted else 'permission_denied'
    for op, params in [('ax.window_text', {'pid': gone, 'level': 'window'}), ('ax.dialog_buttons', {'pid': gone}),
                       ('ax.video_rect', {'pid': gone}), ('ax.watch', {'pid': gone, 'notifications': ['focus']})]:
        got = ask(op, params)
        checks.expect(got.get('error', {}).get('code') == want, f'{op} of an exited process answers {want}',
                      f'answer {got!r:.200}')
    got = ask('input.watch', {'enabled': True})
    checks.expect(got.get('ok') is True if trusted else got.get('error', {}).get('code') == 'permission_denied',
                  f'input.watch {"with" if trusted else "without"} the grant', f'answer {got!r:.200}')
    ask('input.watch', {'enabled': False})
    for op in ('workspace.watch', 'presence.watch'):
        answers = [ask(op, {'enabled': on}).get('result', {}).get('watching') for on in (True, True, False, False)]
        checks.expect(answers == [True, True, False, False],
                      f'{op} turns on and off, each twice', f'answers {answers}')
    got = ask('ax.watch', {'pid': None, 'notifications': []})
    checks.expect(got.get('result') == {'watching': False, 'pid': None}, 'ax.watch null stops, with or without the grant',
                  f'answer {got!r:.200}')

    # cancel right behind an AX read: one answer each, and cancelled exactly when the read was still running.
    target, cancel = n + 1, n + 2
    n += 2
    lines = [{'v': PROTOCOL, 'id': target, 'op': 'ax.window_text', 'params': {'pid': me, 'level': 'window'}},
             {'v': PROTOCOL, 'id': cancel, 'op': 'cancel', 'params': {'target': target}}]
    sent = [json.dumps(m, separators=(',', ':')) + '\n' for m in lines]
    helper.transcript.extend(sent)
    helper.send(''.join(sent).encode('utf-8'))
    answers = [helper.answer(10), helper.answer(10)]
    by_id = {a['id']: (k, a) for k, a in enumerate(answers) if a}
    if checks.expect(set(by_id) == {target, cancel}, 'an AX read and its cancel get one answer each', f'answers {answers!r:.300}'):
        (t_at, t), (c_at, c) = by_id[target], by_id[cancel]
        code = t.get('error', {}).get('code')
        ok = code == 'cancelled' if c['result']['cancelled'] else t_at < c_at and code != 'cancelled'
        checks.expect(ok, 'cancel answers cancelled exactly when the read was still running',
                      f'cancel {c["result"]}, read {code or "ok"}')
    checks.expect(helper.exit_code() == 0, 'session checks exit', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'session checks validate.check', problem)


def protocol_error_checks(exe, checks):
    """A request id not above every earlier one, a "v" that is not the integer protocol version and a last
    line without its newline end the session with exit code 2 and a line on stderr, and get no answer."""
    for label, data in [('a request id not above an earlier one', f'{{"v":{PROTOCOL},"id":1,"op":"screens.list","params":{{}}}}\n'.encode()),
                        (f'"v": {PROTOCOL}.0', f'{{"v":{PROTOCOL}.0,"id":2,"op":"screens.list","params":{{}}}}\n'.encode()),
                        ('a last line without its newline', f'{{"v":{PROTOCOL},"id":2,"op":"screens.list","params":{{}}}}'.encode())]:
        helper = Helper(exe)
        helper.request(win.HELLO)
        helper.send(data)
        exit_code = helper.exit_code(30)
        got = helper.next_line(1)
        checks.expect(got is None and exit_code == 2 and helper.stderr, f'{label} exits 2',
                      f'answer {got!r:.200}, exit {exit_code}')


ONE_PIXEL = {'format': 'png', 'width': 1, 'height': 1,
             'data': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='}


def media_checks(exe, checks):
    """Capture, OCR, the synthetic microphone and the push-to-talk key: params checks, sessions on and off, a second
    mic.start, the same combo twice and a combo another helper holds. A captured window is checked for its size and
    format only and then dropped; nothing captured or heard is printed."""
    helper = Helper(exe)
    helper.request(win.HELLO)
    for n, (op, params) in enumerate([
            ('capture.window', {'window_id': 1, 'format': 'gif'}), ('ocr.recognize', {'window_id': 1, 'image': ONE_PIXEL}),
            ('ocr.recognize', {'image': dict(ONE_PIXEL, data='not base64')}), ('ocr.recognize', {'image': dict(ONE_PIXEL, data='AAAA')}),
            ('mic.start', {'session': '', 'locale': 'en-US'}), ('mic.start', {'session': 'm'}), ('mic.stop', {}),
            ('ptt.register', {'combo': ''})], start=2):
        got = helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}
        checks.expect(got.get('error', {}).get('code') == 'bad_request', f'{op} {json.dumps(params)[:60]} answers bad_request',
                      f'answer {shape(got)!r:.200}')
    checks.expect(helper.exit_code() == 0, 'bad media params session exit', '')

    helper = Helper(exe)
    helper.request(win.HELLO)
    n = 1

    def ask(op, params):
        nonlocal n
        n += 1
        return helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}

    def code(got):
        return got.get('error', {}).get('code')

    screen = granted('screenRecording')
    windows = ask('windows.list', {'layer0_only': True}).get('result', {}).get('windows', [])
    if windows:
        got = ask('capture.window', {'window_id': windows[0]['window_id'], 'max_long_side': 64})
        image = got.get('result', {}).get('image', {})
        data = base64.b64decode(image.get('data', ''))
        checks.expect(data[:4] == b'\x89PNG' and image.get('format') == 'png' and 0 < max(image['width'], image['height']) <= 64
                      and got['result']['scale'] > 0 if screen else code(got) == 'permission_denied',
                      'capture.window of a window on screen: a PNG within max_long_side' if screen else 'capture.window without the grant',
                      f'answer {shape(got)!r:.200}')
        del data, image, got
        got = ask('capture.window', {'window_id': windows[0]['window_id'], 'format': 'jpeg', 'max_long_side': 64, 'max_bytes': 1})
        checks.expect(code(got) == ('too_large' if screen else 'permission_denied'), 'capture.window over max_bytes',
                      f'answer {shape(got)!r:.200}')

    got = ask('mic.start', {'session': 'm-1', 'locale': 'zh-CN', 'transcribe': False, 'level_events': True, 'device': 'c12-replay-absent'})
    checks.expect(got.get('result') == {'session': 'm-1', 'locale': 'zh-CN', 'sample_rate': 16000, 'device': None},
                  'mic.start of the synthetic tone, an absent input asked for', f'answer {shape(got)!r:.200}')
    got = ask('mic.start', {'session': 'm-2', 'locale': 'zh-CN', 'transcribe': False})
    checks.expect(code(got) == 'mic_busy', 'a second mic.start answers mic_busy', f'answer {shape(got)!r:.200}')
    got = ask('attention.sample', {})
    checks.expect(got.get('ok') is True and got['result']['mic_active'] is None, 'mic_active is null while the helper records',
                  f'mic_active {got.get("result", {}).get("mic_active")!r}')
    levels = helper.events_named('mic.level', 1.0)
    checks.expect(5 <= len(levels) <= 21 and all(d['session'] == 'm-1' and abs(d['rms'] - SYNTHETIC_RMS) < 0.01 for d in levels),
                  'mic.level reports the tone, at most 20 a second', f'{len(levels)} levels, {levels[:2]}')
    got = ask('mic.stop', {'session': 'm-2'})
    checks.expect(code(got) == 'not_recording', 'mic.stop of another session answers not_recording', f'answer {shape(got)!r:.200}')
    got = ask('mic.stop', {'session': 'm-1', 'discard': True})
    result = got.get('result', {})
    checks.expect(result.get('session') == 'm-1' and result.get('text') == '' and result.get('duration_ms', 0) >= 900,
                  'mic.stop with discard answers no text and the duration', f'answer {shape(got)!r:.200}')
    checks.expect(helper.events_named('mic.level', 0.3) == [], 'no mic.level after mic.stop', '')
    got = ask('mic.stop', {'session': 'm-1'})
    checks.expect(code(got) == 'not_recording', 'a second mic.stop answers not_recording', f'answer {shape(got)!r:.200}')
    got = ask('mic.start', {'session': 'm-3', 'locale': 'xx-YY'})
    checks.expect(code(got) == 'locale_unsupported', 'mic.start in a locale SpeechTranscriber lacks', f'answer {shape(got)!r:.200}')
    got = ask('speech.model', {'locale': 'xx-YY'})
    checks.expect(got.get('result') == {'state': 'unsupported', 'bytes': None, 'source': 'apple'},
                  'speech.model in a locale SpeechTranscriber lacks', f'answer {shape(got)!r:.200}')
    model = ask('speech.model', {'locale': 'en-US'})
    ready = model.get('result', {}).get('state') == 'ready'
    got = ask('mic.start', {'session': 'm-4', 'locale': 'en-US'})
    checks.expect(got.get('result', {}).get('locale') == 'en-US' if ready else code(got) == 'model_missing',
                  'mic.start with the recognizer on the tone, or model_missing while speech.model says the assets are not',
                  f'speech.model {model.get("result")}, answer {shape(got)!r:.200}')
    if ready:
        helper.events_named('speech.partial', 0.5)
        got = ask('mic.stop', {'session': 'm-4'})
        checks.expect(got.get('ok') is True and isinstance(got['result'].get('text'), str), 'mic.stop waits for the transcript',
                      f'answer {shape(got)!r:.200}')
    got = ask('attention.sample', {})
    checks.expect(got.get('result', {}).get('mic_active') in (True, False, None), 'attention.sample after the recording',
                  f'answer {shape(got)!r:.200}')

    answers = [ask('ptt.register', {'combo': REPLAY_COMBO}).get('result') for _ in range(2)]
    checks.expect(answers == [{'registered': True}] * 2, 'ptt.register of the same combo twice', f'answers {answers}')
    other = Helper(exe)
    other.request(win.HELLO)
    got = other.request({'v': PROTOCOL, 'id': 2, 'op': 'ptt.register', 'params': {'combo': REPLAY_COMBO}}) or {}
    checks.expect(code(got) == 'hotkey_taken', 'ptt.register of a combo another helper holds answers hotkey_taken',
                  f'answer {got!r:.200}')
    got = ask('ptt.register', {'combo': 'control+f99'})
    checks.expect(code(got) == 'bad_hotkey', 'ptt.register of an unknown key', f'answer {got!r:.200}')
    got = ask('ptt.unregister', {})
    checks.expect(got.get('result') == {'unregistered': True}, 'ptt.unregister keeps the combo through a bad one', f'answer {got!r:.200}')
    got = other.request({'v': PROTOCOL, 'id': 3, 'op': 'ptt.register', 'params': {'combo': REPLAY_COMBO}}) or {}
    checks.expect(got.get('result') == {'registered': True}, 'the combo is free once unregistered', f'answer {got!r:.200}')
    checks.expect(other.exit_code() == 0, 'second helper exit', '')
    got = ask('ptt.register', {'combo': 'right_option'})
    checks.expect(got.get('result') == {'registered': True} if granted('inputMonitoring') else code(got) == 'permission_denied',
                  'ptt.register right_option', f'answer {got!r:.200}')
    answers = [ask('ptt.unregister', {}).get('result') for _ in range(2)]
    checks.expect(answers == [{'unregistered': granted('inputMonitoring')}, {'unregistered': False}],
                  'ptt.unregister twice', f'answers {answers}')
    ask('mic.start', {'session': 'm-5', 'locale': 'en-US', 'transcribe': False})
    checks.expect(helper.exit_code() == 0, 'media session exit while recording', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'media session validate.check', problem)


def first_capture_checks(exe, checks):
    """A capture as a fresh helper's first request after hello, with no screens.list or windows.list before it:
    capture.window of the replay's own window (ac-helper-testwindow) answers and leaves the helper running. The pixels are
    checked for their size only."""
    screen = granted('screenRecording')
    window = subprocess.Popen([str(TEST_WINDOW)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')
    try:
        ready, _, _ = select.select([window.stdout], [], [], 10)
        first = (window.stdout.readline() if ready else '').split()
        if not checks.expect(len(first) == 2, 'the replay window starts for the first capture', f'line {first}'):
            return
        wid = int(first[1])
        helper = Helper(exe)
        helper.request(win.HELLO)
        for n in range(2, 22):
            got = helper.request({'v': PROTOCOL, 'id': n, 'op': 'capture.window', 'params': {'window_id': wid, 'max_long_side': 64}}) or {}
            if got.get('error', {}).get('code') != 'window_gone':
                break
            time.sleep(0.1)  # the window server lists the panel a moment after it shows
        image = got.get('result', {}).get('image', {})
        checks.expect(image.get('format') == 'png' and 0 < max(image['width'], image['height']) <= 64 if screen
                      else got.get('error', {}).get('code') == 'permission_denied',
                      'capture.window as a fresh helper\'s first request', f'answer {shape(got)!r:.200}')
        del image, got
        status = helper.exit_code()
        checks.expect(status == 0, 'first capture.window session exit', f'exit {status}, stderr {b"".join(helper.stderr)[-200:]!r}')
    finally:
        window.stdin.close()
        window.wait(10)


def stream_checks(exe, checks):
    """stream.start and stream.stop: params out of range are bad_request; on the replay's own window
    (ac-helper-testwindow) a pid that is not its owner's is window_gone, and with the Screen Recording grant the first
    stream.frame follows the answer, a whole JPEG of the size it claims within max_side with change_ratio 1, a new text in
    the window's field gives another, nothing follows stream.stop's answer, and the window closing gives stream.ended
    window_gone; without the grant stream.start is permission_denied. Frames are checked for their size only and dropped."""
    me = os.getpid()
    helper = Helper(exe)
    helper.request(win.HELLO)
    for n, params in enumerate([{'pid': me}, {'pid': me, 'window_id': 1, 'max_fps': 61}, {'pid': me, 'window_id': 1, 'max_fps': 0},
                                {'pid': me, 'window_id': 1, 'max_side': 1281}, {'pid': me, 'window_id': 1, 'quality': 0},
                                {'pid': me, 'window_id': 1, 'quality': 1.5}, {'pid': me, 'window_id': 1, 'quality': 'high'}], start=2):
        got = helper.request({'v': PROTOCOL, 'id': n, 'op': 'stream.start', 'params': params}) or {}
        checks.expect(got.get('error', {}).get('code') == 'bad_request', f'stream.start {json.dumps(params)} answers bad_request',
                      f'answer {got!r:.200}')
    checks.expect(helper.exit_code() == 0, 'bad stream params session exit', '')

    screen = granted('screenRecording')
    window = subprocess.Popen([str(TEST_WINDOW)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')

    def window_line():
        ready, _, _ = select.select([window.stdout], [], [], 10)
        return window.stdout.readline().strip() if ready else ''

    try:
        first = window_line().split()
        if not checks.expect(len(first) == 2, 'the replay window starts for the stream', f'line {first}'):
            return
        pid, wid = map(int, first)
        helper = Helper(exe)
        helper.request(win.HELLO)
        n = 1

        def ask(op, params):
            nonlocal n
            n += 1
            return helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}

        def code(got):
            return got.get('error', {}).get('code')

        got = ask('stream.start', {'pid': me, 'window_id': wid})
        checks.expect(code(got) == ('window_gone' if screen else 'permission_denied'),
                      'stream.start of a window another process owns', f'answer {got!r:.200}')
        for _ in range(20):
            got = ask('stream.start', {'pid': pid, 'window_id': wid, 'max_side': 160})
            if code(got) != 'window_gone':
                break
            time.sleep(0.1)  # the window server lists the panel a moment after it shows
        if not screen:
            checks.expect(code(got) == 'permission_denied', 'stream.start without the grant', f'answer {got!r:.200}')
        elif checks.expect(got.get('result') == {'window_id': wid, 'capturer_pid': helper.proc.pid, 'replaced': False},
                           'stream.start of the replay window, the helper capturing', f'answer {got!r:.200}'):
            frames = helper.events_named('stream.frame', 2.5)
            frame = frames[0] if frames else {}
            size = win.image_size(base64.b64decode(frame.get('jpeg', '')), 'jpeg')
            checks.expect(frame.get('window_id') == wid and frame.get('change_ratio') == 1 and frame.get('downscaled') is False
                          and size == (frame['width'], frame['height']) and max(size) <= 160 and frame['bounds']['width'] > 0,
                          'the first stream.frame follows the answer: a whole JPEG within max_side',
                          f'{len(frames)} frames, first {shape(frame)!r:.300}, decoded size {size}')
            window.stdin.write(f'value c12 stream {time.monotonic()}\n')
            window.stdin.flush()
            window_line()
            later = helper.events_named('stream.frame', 2.5)
            checks.expect(len(later) >= 1 and 0 < later[0]['change_ratio'] <= 1 and later[0]['seq'] > frame.get('seq', 0),
                          'a new text in the window gives another stream.frame', f'{len(later)} frames')
            del frames, frame, later
            got = ask('stream.stop', {})
            window.stdin.write('value c12 stopped\n')
            window.stdin.flush()
            window_line()
            checks.expect(got.get('result') == {'stopped': True} and helper.events_named('stream.frame', 1.5) == [],
                          'nothing follows stream.stop', f'answer {got!r:.200}')
            got = ask('stream.start', {'pid': pid, 'window_id': wid, 'max_fps': 0.5, 'max_side': 160, 'quality': 0.3})
            checks.expect(got.get('result', {}).get('replaced') is False and len(helper.events_named('stream.frame', 1.5)) == 1,
                          'a stream started again sends its first frame', f'answer {shape(got)!r:.200}')
            window.stdin.close()
            window.wait(10)
            ended = helper.events_named('stream.ended', 3)
            checks.expect(ended == [{'window_id': wid, 'reason': 'window_gone'}], 'the window closing gives stream.ended',
                          f'events {ended}')
            got = ask('stream.stop', {})
            checks.expect(got.get('result') == {'stopped': False}, 'stream.stop after the window went', f'answer {got!r:.200}')
        status = helper.exit_code()
        checks.expect(status == 0, 'stream session exit', f'exit {status}, stderr {b"".join(helper.stderr)[-200:]!r}')
        problem = win.validate.check(helper.transcript, win.SPEC)
        checks.expect(problem is None, 'stream session validate.check', problem)
    finally:
        if not window.stdin.closed:
            window.stdin.close()
        window.wait(10)


DENIED = ('AC_HELPER_AX_DENIED', 'AC_HELPER_SCREEN_DENIED', 'AC_HELPER_MIC_DENIED', 'AC_HELPER_INPUT_DENIED')


def silence_checks(exe, checks):
    """mic.start's end_silence_ms and no_speech_ms on the synthetic tone stopped after a second (AC_HELPER_MIC_TONE_SECONDS),
    and on silence from the start: one mic.silence, heard true once the tone has stopped for end_silence_ms, heard false
    once no_speech_ms has gone by without it; the session records on until mic.stop, which answers no transcript."""
    for tone, params, heard, within in (('1', {'end_silence_ms': 800, 'no_speech_ms': 8000}, True, (1.6, 3.5)),
                                        ('0', {'end_silence_ms': 800, 'no_speech_ms': 1500}, False, (1.4, 3.0))):
        os.environ['AC_HELPER_MIC_TONE_SECONDS'] = tone
        try:
            helper = Helper(exe)
        finally:
            del os.environ['AC_HELPER_MIC_TONE_SECONDS']
        helper.request(win.HELLO)
        session = f'silence-{tone}'
        started = time.monotonic()
        got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'mic.start',
                              'params': dict(params, session=session, locale='en-US', transcribe=False)}) or {}
        checks.expect(got.get('result', {}).get('session') == session, f'mic.start {session} records the tone',
                      f'answer {shape(got)!r:.200}')
        silences, at = [], None
        while at is None and (left := started + within[1] - time.monotonic()) > 0:
            line = helper.next_line(left)
            if line and json.loads(line).get('event') == 'mic.silence':
                silences.append(json.loads(line)['data'])
                at = time.monotonic() - started
        silences += helper.events_named('mic.silence', 0.6)
        checks.expect(silences == [{'session': session, 'heard': heard}] and at is not None and at >= within[0],
                      f'{session}: one mic.silence, heard {heard}, {within[0]}–{within[1]} s after the start',
                      f'events {silences} at {at}')
        got = helper.request({'v': PROTOCOL, 'id': 3, 'op': 'mic.stop', 'params': {'session': session}}) or {}
        checks.expect(got.get('result', {}).get('text') == '' and got['result'].get('duration_ms', 0) >= within[0] * 1000,
                      f'{session}: mic.stop after mic.silence answers the recording', f'answer {shape(got)!r:.200}')
        checks.expect(helper.exit_code() == 0, f'{session} session exit', '')
        problem = win.validate.check(helper.transcript, win.SPEC)
        checks.expect(problem is None, f'{session} session validate.check', problem)


def denied_checks(exe, checks):
    """The no-grant paths on a Mac that may have the grants: the AC_HELPER_*_DENIED switches make the helper's checks of
    Accessibility, Screen Recording, Microphone and Input Monitoring fail. The real microphone stays closed: the grant
    check comes before it."""
    synthetic = os.environ.pop('AC_HELPER_MIC_SYNTHETIC', None)
    os.environ.update(dict.fromkeys(DENIED, '1'))
    try:
        helper = Helper(exe)
    finally:
        for name in DENIED:
            del os.environ[name]
        if synthetic:
            os.environ['AC_HELPER_MIC_SYNTHETIC'] = synthetic
    helper.request(win.HELLO)
    me = os.getpid()
    asks = [('ax.focused', {}), ('ax.focused', {'pid': me}), ('ax.dialog_buttons', {'pid': me}), ('ax.overlays', {}),
            ('ax.hit_chain', {'point': OFF_SCREEN}), ('ax.window_text', {'pid': me, 'level': 'focused'}),
            ('ax.selected_text', {'pid': me}), ('ax.video_rect', {'pid': me}),
            ('ax.watch', {'pid': me, 'notifications': ['focus']}), ('input.watch', {'enabled': True}),
            ('capture.window', {'window_id': ABSENT_WINDOW}), ('ocr.recognize', {'window_id': ABSENT_WINDOW}),
            ('stream.start', {'pid': me, 'window_id': ABSENT_WINDOW}), ('mic.start', {'session': 'denied', 'locale': 'en-US'}),
            ('ptt.register', {'combo': 'right_option'}), ('control.observe', {'pid': me, 'window_id': ABSENT_WINDOW, 'lifetime_ms': 60000}),
            ('control.act', {'snapshot_id': 'o-none-1', 'action': 'click', 'x': 1, 'y': 1})]
    for n, (op, params) in enumerate(asks, start=2):
        got = helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}
        checks.expect(got.get('error', {}).get('code') == 'permission_denied', f'{op} without the grant answers permission_denied',
                      f'answer {got!r:.200}')
    n = len(asks) + 2
    for op, params, want in [('ax.watch', {'pid': None, 'notifications': []}, {'watching': False, 'pid': None}),
                             ('input.watch', {'enabled': False}, {'watching': False})]:
        got = helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}
        checks.expect(got.get('result') == want, f'{op} stops without the grant', f'answer {got!r:.200}')
        n += 1
    got = helper.request({'v': PROTOCOL, 'id': n, 'op': 'attention.sample', 'params': {}}) or {}
    result = got.get('result', {})
    checks.expect(got.get('ok') is True and result.get('focus_role') is None and result.get('capture_indicator') is None,
                  'attention.sample without the grant leaves the AX fields null', f'answer {shape(got)!r:.300}')
    checks.expect(helper.exit_code() == 0, 'no-grant session exit', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'no-grant session validate.check', problem)


def connect(path, payload=b''):
    """A connection to control.listen's endpoint that has sent `payload`."""
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(5)
    client.connect(path)
    try:
        client.sendall(payload)
    except OSError:
        pass  # the helper closed it
    return client


def reply(client):
    """What the helper wrote before it closed the connection, or None when it stayed open past the timeout."""
    data = b''
    try:
        while chunk := client.recv(65536):
            data += chunk
    except OSError:
        return None
    finally:
        client.close()
    return data


def control_checks(exe, checks):
    """control.listen and control.respond over a socket in a private temporary directory: the modes of the directory
    and the socket, a second listen here and in another helper, bad params, a request and its answer, an answer to a
    connection that hung up or never was, a line over 64 KiB, a fifth connection at once, a desktop_cancel beside four
    requests waiting for their answers, and the socket gone after exit."""
    run = Path(CONTROL_DIR[0]) / 'run'
    endpoint = str(run / 'cc.sock')
    listen = {'endpoint': endpoint}
    helper = Helper(exe)
    helper.request(win.HELLO)
    n = 1

    def ask(op, params):
        nonlocal n
        n += 1
        return helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}

    def code(got):
        return got.get('error', {}).get('code')

    for params, why in [({'endpoint': 'run/cc.sock'}, 'a relative path'),
                        ({'endpoint': f'{run}/{"s" * 120}.sock'}, 'an endpoint over 103 bytes')]:
        got = ask('control.listen', params)
        checks.expect(code(got) == 'endpoint_unavailable', f'control.listen with {why} answers endpoint_unavailable', f'answer {got!r:.200}')
    got = ask('control.listen', listen)
    if not checks.expect(got.get('result') == {'endpoint': endpoint}, 'control.listen answers its endpoint', f'answer {got!r:.200}'):
        helper.exit_code()
        return
    modes = [stat.S_IMODE(os.lstat(p).st_mode) for p in (run, endpoint)]
    checks.expect(modes == [0o700, 0o600] and stat.S_ISSOCK(os.lstat(endpoint).st_mode),
                  'control.listen makes a 0700 directory and a 0600 socket', f'modes {[oct(m) for m in modes]}')
    got = ask('control.listen', listen)
    checks.expect(code(got) == 'already_running', 'a second control.listen answers already_running', f'answer {got!r:.200}')
    other = Helper(exe)
    other.request(win.HELLO)
    got = other.request({'v': PROTOCOL, 'id': 2, 'op': 'control.listen', 'params': listen}) or {}
    checks.expect(code(got) == 'already_running', 'control.listen on the endpoint another helper holds answers already_running',
                  f'answer {got!r:.200}')
    checks.expect(other.exit_code() == 0 and os.path.exists(endpoint), 'the other helper leaves the endpoint alone', '')

    def line(message):
        return json.dumps(message).encode('utf-8') + b'\n'

    request = {'id': 'r1', 'session_id': 's', 'method': 'desktop_status', 'params': {}}
    client = connect(endpoint, line(request))
    events = helper.events_named('control.request', 2)
    if checks.expect(len(events) == 1 and events[0]['request'] == request, 'control.request carries the request',
                     f'{len(events)} events'):
        response = {'id': 'r1', 'result': {'enabled': False}}
        got = ask('control.respond', {'conn': events[0]['conn'], 'response': response})
        answer = reply(client)
        checks.expect(got.get('result') == {'sent': True} and answer and answer.endswith(b'\n') and answer.count(b'\n') == 1
                      and json.loads(answer) == response,
                      'control.respond writes the answer and closes the connection', f'answer {got!r:.100}, reply {answer!r:.100}')
        got = ask('control.respond', {'conn': events[0]['conn'], 'response': response})
        checks.expect(code(got) == 'conn_gone', 'a second control.respond answers conn_gone', f'answer {got!r:.200}')
    client = connect(endpoint, line(request))
    events = helper.events_named('control.request', 2)
    client.close()
    helper.events_named('control.request', 0.3)
    got = ask('control.respond', {'conn': events[0]['conn'] if events else 99, 'response': {}})
    checks.expect(len(events) == 1 and code(got) == 'conn_gone', 'control.respond to a connection that hung up answers conn_gone',
                  f'{len(events)} events, answer {got!r:.200}')
    got = ask('control.respond', {'conn': 9999, 'response': {}})
    checks.expect(code(got) == 'conn_gone', 'control.respond to a connection never made answers conn_gone', f'answer {got!r:.200}')
    for params, want in [({'action': 'press'}, 'element_required'), ({'action': 'type', 'element_id': 'e0'}, 'invalid_text'),
                         ({'action': 'set_value', 'element_id': 'e0', 'text': 'x' * 4097}, 'invalid_text'),
                         ({'action': 'click', 'x': 1}, 'invalid_point'), ({'action': 'scroll', 'x': 1, 'y': 1}, 'invalid_scroll'),
                         ({'action': 'key'}, 'invalid_key'), ({'action': 'key', 'key': 'q', 'modifiers': ['cmd']}, 'action_refused'),
                         ({'action': 'key', 'key': 'tab', 'modifiers': ['shift', 'cmd']}, 'action_refused'),
                         ({'action': 'drag', 'x': 1, 'y': 1, 'to_x': 2}, 'invalid_point'), ({'action': 'right_click', 'y': 1}, 'invalid_point'),
                         ({'action': 'select', 'element_id': 'e0'}, 'invalid_range'), ({'action': 'insert_text', 'text': ''}, 'invalid_text'),
                         ({'action': 'click', 'x': 1, 'y': 1}, 'stale_snapshot' if GRANTS.get('accessibility') == 'granted' else 'permission_denied')]:
        got = ask('control.act', dict(params, snapshot_id='o-none-1'))
        checks.expect(code(got) == want, f'control.act {json.dumps(params)[:50]} answers {want}', f'answer {got!r:.200}')
    got = ask('control.read', {'snapshot_id': 'o-none-1', 'element_id': 'e0'})
    checks.expect(code(got) == 'stale_snapshot', 'control.read of a snapshot never made answers stale_snapshot', f'answer {got!r:.200}')
    answer = reply(connect(endpoint, b'{"id":"' + b'0' * 70000))
    checks.expect(answer == b'' and helper.events_named('control.request', 0.3) == [], 'a line over 64 KiB is closed without an answer',
                  f'reply {answer!r:.100}')
    silent = [connect(endpoint) for _ in range(4)]
    helper.events_named('control.request', 0.3)
    started = time.monotonic()
    answer = reply(connect(endpoint))
    checks.expect(answer == b'' and time.monotonic() - started < 1.5, 'a fifth connection at once is closed at once',
                  f'reply {answer!r:.100} after {time.monotonic() - started:.1f} s')
    answers = [reply(c) for c in silent]
    checks.expect(answers == [b''] * 4, 'connections that send nothing are closed after their read timeout', f'replies {answers}')
    client = connect(endpoint, line(request))
    events = helper.events_named('control.request', 2)
    checks.expect(len(events) == 1, 'every closed connection gave its slot back', f'{len(events)} events')
    client.close()
    waiting = [connect(endpoint, line(dict(request, id=f'w{k}'))) for k in range(4)]
    events = helper.events_named('control.request', 1)
    waiting.append(connect(endpoint, line({'id': 'c', 'session_id': 's', 'method': 'desktop_cancel', 'params': {}})))
    late = helper.events_named('control.request', 1)
    checks.expect(len(events) == 4 and [e['request']['method'] for e in late] == ['desktop_cancel'],
                  'a desktop_cancel beside four requests waiting for their answers reaches the main process',
                  f'{len(events)} waiting, then {late!r:.200}')
    for client in waiting:
        client.close()
    checks.expect(helper.exit_code() == 0, 'control listen session exit', '')
    checks.expect(not os.path.exists(endpoint), 'exit removes the endpoint', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'control listen session validate.check', problem)

    # Token-authenticated control.listen: rejects empty token param, rejects missing/wrong client token, strips valid token.
    bad_helper = Helper(exe)
    bad_helper.request(win.HELLO)
    token = 'a' * 64
    auth_ep = f'{run}/control-auth.sock'
    got = bad_helper.request({'v': PROTOCOL, 'id': 2, 'op': 'control.listen', 'params': {'endpoint': auth_ep, 'token': ''}}) or {}
    checks.expect(code(got) == 'bad_request', 'control.listen with empty token answers bad_request', f'answer {got!r:.200}')
    checks.expect(bad_helper.exit_code() == 0, 'control empty-token helper exit', '')

    auth_helper = Helper(exe)
    auth_helper.request(win.HELLO)
    got = auth_helper.request({'v': PROTOCOL, 'id': 2, 'op': 'control.listen', 'params': {'endpoint': auth_ep, 'token': token}}) or {}
    if checks.expect(got.get('result') == {'endpoint': auth_ep}, 'control.listen with token answers its endpoint', f'answer {got!r:.200}'):
        for bad_req, label in [(request, 'missing token'), (dict(request, token='wrong'), 'wrong token')]:
            ans = reply(connect(auth_ep, line(bad_req)))
            parsed = json.loads(ans) if ans else {}
            checks.expect(parsed.get('id') == 'r1' and parsed.get('error', {}).get('code') == 'unauthorized'
                          and auth_helper.events_named('control.request', 0.2) == [],
                          f'control.listen with token rejects {label} with unauthorized', f'reply {ans!r:.200}')
        authed_client = connect(auth_ep, line(dict(request, token=token)))
        events = auth_helper.events_named('control.request', 2)
        if checks.expect(len(events) == 1 and events[0]['request'] == request and 'token' not in events[0]['request'],
                         'control.listen with valid token forwards stripped request', f'{events!r:.200}'):
            response = {'id': 'r1', 'result': {'enabled': True}}
            got = auth_helper.request({'v': PROTOCOL, 'id': 4, 'op': 'control.respond',
                                       'params': {'conn': events[0]['conn'], 'response': response}}) or {}
            ans = reply(authed_client)
            checks.expect(got.get('result') == {'sent': True} and ans and json.loads(ans) == response,
                          'control.respond answers authenticated client', f'answer {got!r:.100}, reply {ans!r:.100}')
    checks.expect(auth_helper.exit_code() == 0, 'control auth session exit', '')
    checks.expect(not os.path.exists(auth_ep), 'auth exit removes the endpoint', '')
    problem = win.validate.check(auth_helper.transcript, win.SPEC)
    checks.expect(problem is None, 'control auth session validate.check', problem)


def window_checks(exe, checks, trusted):
    """control.observe, control.act and control.read on the replay's own window (ac-helper-testwindow, a panel that
    never takes focus): its text field and button, set_value read back, press, snapshots made stale by an action and
    unknown to another helper, an element the snapshot lacks, a point outside the window, a drag that ends outside it,
    press, click, scroll, right_click, double_click, drag and key on a window that does not come to the front under
    AC_HELPER_INPUT_RECORD (its raise recorded, not made; nothing posted), select on the button (unsupported_action) and of a text the field lacks, key and
    insert_text with the focus on its password field (secure_element), select of the field's text read back as its
    selection and insert_text replacing it, the empty diff against an unchanged snapshot and the
    one changed line against an ended one, the lines without text, target_changed once the window moved, an act cancelled during its cooldown and one whose window moved during it. Needs the Accessibility grant; prints a note and checks nothing without."""
    if not trusted:
        print('note: no Accessibility grant; the control ops on the replay window are not checked', flush=True)
        return
    window = subprocess.Popen([str(TEST_WINDOW)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')

    def window_line():
        ready, _, _ = select.select([window.stdout], [], [], 10)
        return window.stdout.readline().strip() if ready else ''

    def tell(line):
        window.stdin.write(line + '\n')
        window.stdin.flush()
        window_line()

    os.environ['AC_HELPER_INPUT_RECORD'] = '1'
    try:
        helper = Helper(exe)
    finally:
        del os.environ['AC_HELPER_INPUT_RECORD']
    try:
        first = window_line().split()
        if not checks.expect(len(first) == 2, 'the replay window starts', f'line {first}'):
            return
        pid, wid = map(int, first)
        helper.request(win.HELLO)
        n = 1

        def ask(op, params):
            nonlocal n
            n += 1
            return helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}

        def code(got):
            return got.get('error', {}).get('code')

        def observe(**extra):
            for _ in range(20):
                got = ask('control.observe', dict({'pid': pid, 'window_id': wid, 'lifetime_ms': 60000, 'include_text': True}, **extra))
                if code(got) != 'window_gone':
                    break
                helper.events_named('control.request', 0.1)  # the window server lists the panel a moment after it shows
            return got.get('result', {}), got

        def find(result, role):
            return next((e for e in result.get('elements', []) if e['role'] == role), {})

        def line(result, role):
            """The line of the first element of `role` in a whole tree, without its number."""
            entry = find(result, role)
            for text in result.get('tree', '').split('\n'):
                number, _, rest = text.lstrip('\t').partition(' ')
                if number == entry.get('element_id'):
                    return rest
            return ''

        for _ in range(20):
            result, got = observe()
            target = result.get('target', {})
            if target.get('bounds', {}).get('width') == 220:
                break
            # On a busy machine the panel is 218 wide as it appears; a snapshot taken then is stale once it settles.
            helper.events_named('control.request', 0.1)
        field, button = find(result, 'AXTextField'), find(result, 'AXButton')
        if not checks.expect(target.get('pid') == pid and target.get('window_id') == wid and target.get('bounds', {}).get('width') == 220
                             and line(result, 'AXTextField').endswith('Value: c12 replay') and line(result, 'AXButton') == 'button Press'
                             and 'AXPress' in button.get('actions', []) and result.get('truncated') is False and result.get('mode') == 'full'
                             and result.get('lines') == len(result.get('tree', '').split('\n')),
                             'control.observe reads the replay window: its text field and its button', f'answer {shape(got)!r:.300}'):
            return
        checks.expect(result.get('focused') == field['element_id'], 'control.observe gives the focused text field',
                      f'focused {result.get("focused")!r}, field {field["element_id"]!r}')
        snapshot = result['snapshot_id']
        result, got = observe(previous=snapshot)
        checks.expect(result.get('mode') == 'diff' and result.get('tree') == '' and find(result, 'AXButton').get('element_id') == button['element_id'],
                      'control.observe against an unchanged snapshot is an empty diff with every element', f'answer {shape(got)!r:.200}')
        got = ask('control.read', {'snapshot_id': snapshot, 'element_id': field['element_id']})
        checks.expect(got.get('result', {}).get('value') == 'c12 replay', 'control.read reads the text field', f'answer {shape(got)!r:.200}')
        got = ask('control.act', {'snapshot_id': snapshot, 'action': 'set_value', 'element_id': field['element_id'], 'text': 'set'})
        checks.expect(got.get('result') == {'effect': 'confirmed'}, 'control.act set_value reads the text back', f'answer {got!r:.200}')
        got = ask('control.read', {'snapshot_id': snapshot, 'element_id': field['element_id']})
        checks.expect(code(got) == 'stale_snapshot', 'an action makes the snapshot stale', f'answer {got!r:.200}')
        result, got = observe(previous=snapshot)
        changed = result.get('tree', '').split('\n')
        checks.expect(result.get('mode') == 'diff' and len(changed) == 1 and changed[0].startswith('~')
                      and changed[0].endswith('Value: set'), 'a new observation against the stale snapshot gives the text set as one changed line',
                      f'answer {shape(got)!r:.200}')
        press = {'snapshot_id': result.get('snapshot_id', 'none'), 'action': 'press', 'element_id': find(result, 'AXButton').get('element_id', '1')}
        got = ask('control.act', press)
        checks.expect(code(got) == 'foreground_required', 'control.act press on a window that does not come to the front answers '
                      'foreground_required', f'answer {got!r:.200}')
        # The press that reached the button is checked on a real app (the panel never comes to the front); its text is set here.
        tell('value pressed')
        result, got = observe()
        snapshot = result.get('snapshot_id', 'none')
        field = find(result, 'AXTextField')
        refusals = [({'action': 'press', 'element_id': '999'}, 'element_gone', 'an element the snapshot lacks'),
                    ({'action': 'click', 'x': -5, 'y': 5}, 'invalid_point', 'a point outside the window')]
        front = (ask('attention.sample', {}).get('result', {}).get('front') or {}).get('pid')
        if checks.expect(front != pid, 'the replay window is not the front app',
                         'the replay window took the foreground; a click and a scroll on a window not in front are not checked'):
            refusals += [({'action': 'click', 'x': 10, 'y': 40}, 'foreground_required', 'a click on a window not in front'),
                         ({'action': 'scroll', 'x': 10, 'y': 40, 'delta_y': 5000}, 'foreground_required', 'a scroll on a window not in front'),
                         ({'action': 'right_click', 'x': 10, 'y': 40}, 'foreground_required', 'a right click on a window not in front'),
                         ({'action': 'double_click', 'x': 10, 'y': 40}, 'foreground_required', 'a double click on a window not in front'),
                         ({'action': 'drag', 'x': 10, 'y': 40, 'to_x': 60, 'to_y': 40}, 'foreground_required', 'a drag on a window not in front'),
                         ({'action': 'key', 'key': 'a', 'modifiers': ['cmd']}, 'foreground_required', 'a key to a window not in front')]
        refusals += [({'action': 'drag', 'x': 10, 'y': 40, 'to_x': 10, 'to_y': 500}, 'invalid_point', 'a drag that ends outside the window'),
                     ({'action': 'select', 'element_id': find(result, 'AXButton').get('element_id', '1'), 'text': 'Press'}, 'unsupported_action',
                      'a select on a button'),
                     ({'action': 'select', 'element_id': field.get('element_id', '1'), 'text': 'bread'}, 'invalid_range',
                      'a select of a text the field lacks')]
        for params, want, why in refusals:
            got = ask('control.act', dict(params, snapshot_id=snapshot))
            checks.expect(code(got) == want, f'control.act with {why} answers {want}', f'answer {got!r:.200}')
        window.stdin.write('focus secret\n')
        window.stdin.flush()
        focused = window_line()
        for params in ({'action': 'key', 'key': 'return'}, {'action': 'insert_text', 'text': 'typed'}):
            got = ask('control.act', dict(params, snapshot_id=snapshot))
            checks.expect(focused == 'done' and code(got) == 'secure_element',
                          f'control.act {params["action"]} with the focus on a password field answers secure_element', f'answer {got!r:.200}')
        window.stdin.write('focus field\n')
        window.stdin.flush()
        window_line()
        got = ask('control.read', {'snapshot_id': snapshot, 'element_id': field.get('element_id', '1')})
        checks.expect(got.get('result', {}).get('value') == 'pressed', 'refused actions leave the snapshot live', f'answer {shape(got)!r:.200}')
        got = ask('control.act', {'snapshot_id': snapshot, 'action': 'select', 'element_id': field.get('element_id', '1'), 'start': 1, 'length': 4})
        checks.expect(got.get('result') == {'effect': 'confirmed'}, 'control.act select sets the field\'s selection and reads it back',
                      f'answer {got!r:.200}')
        result, got = observe()
        checks.expect(result.get('selected_text') == 'ress', 'the select is the field\'s selected text', f'answer {shape(got)!r:.200}')
        got = ask('control.act', {'snapshot_id': result.get('snapshot_id', 'none'), 'action': 'insert_text', 'text': 'lay'})
        result, after = observe()
        checks.expect(got.get('result') == {'effect': 'confirmed'} and line(result, 'AXTextField').endswith('Value: played'),
                      'control.act insert_text confirms the exact replacement in the focused field', f'answer {got!r:.200}, then {shape(after)!r:.200}')
        snapshot = result.get('snapshot_id', 'none')
        field = find(result, 'AXTextField')
        result, got = observe(include_text=False)
        checks.expect(result.get('mode') == 'full' and 'pressed' not in result.get('tree', 'pressed') and 'Press' not in result.get('tree', 'Press')
                      and line(result, 'AXButton') == 'button' and result.get('selected_text') is None
                      and 'AXPress' in find(result, 'AXButton').get('actions', []),
                      'control.observe without include_text gives the lines without names or values', f'answer {shape(got)!r:.200}')
        if granted('screenRecording'):
            result, got = observe(include_image=True)
            checks.expect(result.get('image_sensitive') is True and 'image' not in result,
                          'control.observe with include_image takes no picture of a window that holds a password field',
                          f'answer {shape(got)!r:.200}')
            tell('secret off')
            result, got = observe(include_image=True)
            tell('secret on')
            image = result.get('image', {})
            data = base64.b64decode(image.get('data', ''))
            checks.expect(data[:8] == b'\x89PNG\r\n\x1a\n' and image.get('format') == 'png' and image.get('width', 0) >= 220,
                          'control.observe with include_image adds the window as PNG', f'answer {shape(got)!r:.200}')
            del data, image
        other = Helper(exe)
        other.request(win.HELLO)
        got = other.request({'v': PROTOCOL, 'id': 2, 'op': 'control.read', 'params': {'snapshot_id': snapshot, 'element_id': '0'}}) or {}
        checks.expect(code(got) == 'stale_snapshot', "another helper's snapshot is stale", f'answer {got!r:.200}')
        other.exit_code()
        window.stdin.write('move\n')
        window.stdin.flush()
        moved = window_line()
        got = ask('control.read', {'snapshot_id': snapshot, 'element_id': field.get('element_id', '1')})
        checks.expect(moved == 'moved' and code(got) == 'target_changed', 'control.read after the window moved answers target_changed',
                      f'answer {got!r:.200}')
        got = ask('control.act', {'snapshot_id': snapshot, 'action': 'click', 'x': 10, 'y': 40})
        checks.expect(code(got) == 'target_changed', 'control.act after the window moved answers target_changed', f'answer {got!r:.200}')

        def set_value(result, text, id):
            return {'v': PROTOCOL, 'id': id, 'op': 'control.act', 'params': {'snapshot_id': result.get('snapshot_id', 'none'), 'action': 'set_value',
                                                                       'element_id': find(result, 'AXTextField').get('element_id', '1'), 'text': text}}

        result, got = observe()
        ask('control.act', set_value(result, 'before cancel', 0)['params'])
        result, got = observe()
        target, cancel = n + 1, n + 2
        n += 2
        sent = [json.dumps(m, separators=(',', ':')) + '\n'
                for m in (set_value(result, 'cancelled', target), {'v': PROTOCOL, 'id': cancel, 'op': 'cancel', 'params': {'target': target}})]
        helper.transcript.extend(sent)
        helper.send(''.join(sent).encode('utf-8'))
        answers = {a['id']: a for a in (helper.answer(10), helper.answer(10)) if a}
        helper.events_named('control.request', 0.5)  # past the cooldown, when a cancelled act that went on would have written
        result, got = observe()
        checks.expect(answers.get(cancel, {}).get('result') == {'cancelled': True} and line(result, 'AXTextField').endswith('Value: before cancel'),
                      'a control.act cancelled during its cooldown writes nothing', f'answers {answers!r:.200}, then {shape(got)!r:.200}')
        ask('control.act', set_value(result, 'cooled', 0)['params'])
        acted = time.monotonic()
        result, got = observe()
        n += 1
        sent = json.dumps(set_value(result, 'too late', n), separators=(',', ':')) + '\n'
        if time.monotonic() - acted < 0.1:
            helper.transcript.append(sent)
            helper.send(sent.encode('utf-8'))
            time.sleep(0.05)  # the act's own checks are done; it waits out the cooldown, which the move falls in
            window.stdin.write('move\n')
            window.stdin.flush()
            moved = window_line()
            got = helper.answer(5) or {}
            checks.expect(moved == 'moved' and code(got) == 'target_changed',
                          'control.act checks the window again after its cooldown: moved meanwhile, it answers target_changed', f'answer {got!r:.200}')
        else:
            print('note: the observation took longer than the cooldown; the window moving during it is not checked', flush=True)
    finally:
        status = helper.exit_code()
        window.stdin.close()
        window.wait(10)
    checks.expect(status == 0, 'control window session exit', '')
    recorded = [l for l in helper.stderr if b'recorded input' in l]
    checks.expect(recorded == [], 'nothing reached the point of posting input', f'{len(recorded)} recorded')
    raised = [l for l in helper.stderr if b'recorded raise' in l]
    checks.expect(len(raised) == 7 and all(f'pid={pid} window={wid}'.encode() in l for l in raised),
                  'each action that needs the front raised the window first, the press and the six of the refusals',
                  f'{len(raised)} raises recorded')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'control window session validate.check', problem)


def ax_watch_checks(exe, checks, trusted):
    """ax.watch on the replay's own window (ac-helper-testwindow, whose app reports its text field as the focus without
    taking the keyboard): the focus and the window read as it subscribes, element_key, read_value, manual_accessibility,
    no text of a focus inside the password field and the text of the same one inside the field (and ax.focused's selection
    of each), two watch ids and the default one side by side, source_key of the focused element and of another one, the window of a
    title notification, and stopping one watch id. Needs the Accessibility grant; prints a note and checks nothing
    without."""
    if not trusted:
        print('note: no Accessibility grant; ax.watch on the replay window is not checked', flush=True)
        return
    window = subprocess.Popen([str(TEST_WINDOW)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')

    def window_line():
        ready, _, _ = select.select([window.stdout], [], [], 10)
        return window.stdout.readline().strip() if ready else ''

    def tell(command):
        window.stdin.write(command + '\n')
        window.stdin.flush()
        return window_line()

    helper = Helper(exe)
    try:
        first = window_line().split()
        if not checks.expect(len(first) == 2, 'the replay window starts for ax.watch', f'line {first}'):
            return
        pid = int(first[0])
        helper.request(win.HELLO)
        n = 1

        def ask(op, params):
            nonlocal n
            n += 1
            return helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}

        def notified(kind, wait=1.0):
            return [e for e in helper.events_named('ax.notification', wait) if e['notification'] == kind]

        got = ask('ax.watch', {'pid': pid, 'notifications': ['focus', 'window', 'title', 'value'], 'watch_id': 'activity',
                               'read_value': True, 'manual_accessibility': True})
        result = got.get('result', {})
        element = result.get('element') or {}
        key = element.get('element_key')
        checks.expect(result.get('watching') is True and result.get('watch_id') == 'activity' and element.get('role') == 'AXTextField'
                      and isinstance(key, str) and element.get('value') == 'c12 replay' and element.get('value_length') == 10
                      and (result.get('window') or {}).get('title') == 'c12 replay'
                      and isinstance(result.get('manual_accessibility'), bool),
                      'ax.watch reads the focused field, its text and the window of the replay window as it subscribes',
                      f'answer {shape(got)!r:.300}')
        inner, focused = {}, {}
        for parent in ('secret', 'field'):
            tell(f'focus inner {parent}')
            got = ask('ax.watch', {'pid': pid, 'notifications': ['focus'], 'watch_id': 'inner', 'read_value': True})
            inner[parent] = got.get('result', {}).get('element') or {}
            focused[parent] = ask('ax.focused', {'pid': pid, 'check_selection': True}).get('result', {}).get('focus') or {}
        tell('focus field')
        ask('ax.watch', {'pid': None, 'notifications': [], 'watch_id': 'inner'})
        hidden, shown = inner['secret'], inner['field']
        checks.expect(hidden.get('role') == 'AXTextField' and 'value' in hidden and hidden.get('value') is None
                      and hidden.get('value_length') is None and hidden.get('label') is None
                      and shown.get('role') == 'AXTextField' and shown.get('value') == 'c12-replay-inner'
                      and shown.get('value_length') == 16,
                      'ax.watch reads no text of a focus inside a password field, and reads it inside a plain field',
                      f'inside the password field {shape(hidden)!r:.200}, inside the field {shape(shown)!r:.200}')
        hidden, shown = focused['secret'], focused['field']
        checks.expect(hidden.get('role') == 'AXTextField' and 'selection_empty' not in hidden and 'caret_offset' not in hidden
                      and shown.get('role') == 'AXTextField' and shown.get('selection_empty') is False,
                      'ax.focused reads no selection of a focus inside a password field, and reads it inside a plain field',
                      f'inside the password field {shape(hidden)!r:.200}, inside the field {shape(shown)!r:.200}')
        got = ask('ax.watch', {'pid': pid, 'notifications': ['value'], 'watch_id': 'context'})
        result = got.get('result', {})
        checks.expect(result.get('watch_id') == 'context' and (result.get('element') or {}).get('element_key') == key
                      and 'value' not in (result.get('element') or {}) and 'manual_accessibility' not in result,
                      'a second watch id subscribes beside the first, without the text', f'answer {shape(got)!r:.300}')
        got = ask('ax.watch', {'pid': pid, 'notifications': ['title']})
        checks.expect(got.get('result', {}).get('watching') is True and 'watch_id' not in got.get('result', {}),
                      'the default subscription subscribes beside them without a watch id', f'answer {shape(got)!r:.300}')
        tell('value typed')
        by_id = {e.get('watch_id'): e for e in notified('value')}
        activity, context = by_id.get('activity', {}), by_id.get('context', {})
        checks.expect(set(by_id) == {'activity', 'context'} and (activity.get('element') or {}).get('value') == 'typed'
                      and activity.get('source_key') == key == context.get('source_key')
                      and (context.get('element') or {}).get('element_key') == key and 'value' not in (context.get('element') or {})
                      and 'window' not in activity,
                      'a value change of the focused field reaches both watch ids, its text only where asked',
                      f'watch ids {sorted(map(str, by_id))}, {shape(activity)!r:.200}')
        tell('other')
        events = notified('value')
        checks.expect(len(events) >= 2 and all(e.get('source_key') not in (None, key) and (e.get('element') or {}).get('element_key') == key
                                               for e in events),
                      'a value change of another element names it in source_key', f'{len(events)} events')
        tell('title renamed')
        events = notified('title')
        checks.expect({e.get('watch_id') for e in events} == {'activity', None}
                      and all((e.get('window') or {}).get('title') == 'renamed' for e in events),
                      'a title change carries the focused window to the watches that asked for it', f'{shape(events)!r:.300}')
        got = ask('ax.watch', {'pid': None, 'notifications': [], 'watch_id': 'context'})
        checks.expect(got.get('result') == {'watching': False, 'pid': None, 'watch_id': 'context'},
                      'ax.watch null with a watch id stops that one', f'answer {got!r:.200}')
        tell('value again')
        events = notified('value')
        checks.expect(len(events) >= 1 and {e.get('watch_id') for e in events} == {'activity'},
                      'the other subscriptions stay', f'watch ids {[e.get("watch_id") for e in events]}')
        ask('ax.watch', {'pid': None, 'notifications': [], 'watch_id': 'activity'})
        got = ask('ax.watch', {'pid': None, 'notifications': []})
        tell('title quiet')
        checks.expect(got.get('result') == {'watching': False, 'pid': None} and notified('title', 0.5) == [],
                      'no notification once every subscription stopped', f'answer {got!r:.200}')
        # A stop of one watch id sent while its start waits on the window's app, stopped so that each AX message to it
        # waits out its timeout: the stop, sent last, wins.
        os.kill(window.pid, signal.SIGSTOP)
        try:
            for params in ({'pid': pid, 'notifications': ['title'], 'watch_id': 'race'},
                           {'pid': None, 'notifications': [], 'watch_id': 'race'}):
                n += 1
                line = json.dumps({'v': PROTOCOL, 'id': n, 'op': 'ax.watch', 'params': params}, separators=(',', ':'))
                helper.transcript.append(line + '\n')
                helper.send(line.encode('utf-8') + b'\n')
                time.sleep(0.05)
            answers = [helper.answer(4)]
        finally:
            os.kill(window.pid, signal.SIGCONT)
        answers.append(helper.answer(4))
        tell('title raced')
        events = [e for e in notified('title', 0.5) if e.get('watch_id') == 'race']
        checks.expect(all(answers) and events == [], 'a stop sent while a start of the same watch id subscribes leaves it stopped',
                      f'{len(events)} events of the stopped watch')
    finally:
        status = helper.exit_code()
        window.stdin.close()
        window.wait(10)
    checks.expect(status == 0, 'ax.watch window session exit', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'ax.watch window session validate.check', problem)


def window_text_checks(exe, checks, trusted):
    """ax.window_text on the replay's own window (ac-helper-testwindow, whose app reports its text field as the focus): one
    read gives the window's tree with a long field value whole and no cursor, the password field left out; the focused
    level gives the field's line without its value; a window whose app stopped answering answers ax_timeout after one
    message timed out. Needs the Accessibility grant; prints a note and checks nothing without."""
    if not trusted:
        print('note: no Accessibility grant; ax.window_text on the replay window is not checked', flush=True)
        return
    window = subprocess.Popen([str(TEST_WINDOW)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')

    def window_line():
        ready, _, _ = select.select([window.stdout], [], [], 10)
        return window.stdout.readline().strip() if ready else ''

    helper = Helper(exe)
    try:
        first = window_line().split()
        if not checks.expect(len(first) == 2, 'the replay window starts for ax.window_text', f'line {first}'):
            return
        pid = int(first[0])
        long_value = ''.join(f'{k:03d},' for k in range(60))
        window.stdin.write(f'value {long_value}\n')
        window.stdin.flush()
        window_line()
        helper.request(win.HELLO)
        n = 1

        def ask(params):
            nonlocal n
            n += 1
            return (helper.request({'v': PROTOCOL, 'id': n, 'op': 'ax.window_text', 'params': params}) or {}).get('result', {})

        result = ask({'pid': pid, 'level': 'window'})
        coverage = result.get('coverage', {})
        fields = [node for node in result.get('nodes', []) if node['role'] == 'AXTextField']
        lines = result.get('text', '').split('\n')
        checks.expect(result.get('matched') is True and coverage.get('status') == 'complete' and 'next_cursor' not in coverage
                      and [node.get('value') for node in fields] == [long_value] and lines[0].startswith('0 window')
                      and any(line.endswith(f'text field, Value: {long_value}') for line in lines)
                      and coverage.get('captured_nodes') == len(result.get('nodes', [])),
                      'one ax.window_text read gives the window\'s tree with a long field value whole and no password field',
                      f'answer {shape(result)!r:.300}')
        result = ask({'pid': pid, 'level': 'focused'})
        nodes = result.get('nodes', [])
        head = result.get('text', '').split('\n')[0]
        checks.expect(len(nodes) == 1 and nodes[0].get('role') == 'AXTextField' and nodes[0].get('value') is None
                      and head.startswith('0 text field') and 'Value:' not in head
                      and result.get('coverage', {}).get('status') == 'complete',
                      'ax.window_text at the focused level gives the focused field\'s line without its value',
                      f'answer {shape(result)!r:.300}')
        # Stopped, the window's app lets each AX message wait out its 250 ms; the first one puts it on the skip list.
        os.kill(window.pid, signal.SIGSTOP)
        try:
            n += 1
            started = time.monotonic()
            got = helper.request({'v': PROTOCOL, 'id': n, 'op': 'ax.window_text', 'params': {'pid': pid, 'level': 'window'}})
            took = time.monotonic() - started
        finally:
            os.kill(window.pid, signal.SIGCONT)
        checks.expect((got or {}).get('error', {}).get('code') == 'ax_timeout' and took < 0.45,
                      'a window whose app stopped answering answers ax_timeout after one message timed out',
                      f'answer {shape(got)!r:.200} after {took:.2f} s')
    finally:
        status = helper.exit_code()
        window.stdin.close()
        window.wait(10)
    checks.expect(status == 0, 'ax.window_text window session exit', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'ax.window_text window session validate.check', problem)


def watch_order_checks(exe, checks, trusted):
    """A watch's events follow its success answer: with AC_HELPER_WATCH_PROBE each watch sends one event of its own as it
    starts, which must arrive after the answer and not before it."""
    os.environ['AC_HELPER_WATCH_PROBE'] = '1'
    try:
        helper = Helper(exe)
    finally:
        del os.environ['AC_HELPER_WATCH_PROBE']
    helper.request(win.HELLO)
    watches = [('workspace.watch', {'enabled': True}, 'workspace.changed'), ('presence.watch', {'enabled': True}, 'presence.edge'),
               ('input.watch', {'enabled': True}, 'input.activity'),
               ('ax.watch', {'pid': os.getpid(), 'notifications': ['focus']}, 'ax.notification')]
    for n, (op, params, event) in enumerate(watches, start=2):
        if op in NEEDS_AX and not trusted:
            continue
        line = json.dumps({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}, separators=(',', ':'))
        helper.transcript.append(line + '\n')
        helper.send(line.encode('utf-8') + b'\n')
        before, answer, deadline = [], None, time.monotonic() + 5
        while answer is None and (left := deadline - time.monotonic()) > 0:
            got = helper.next_line(left)
            if not got:
                break
            message = json.loads(got)
            if 'event' in message:
                before.append(message['event'])
            else:
                answer = message
        after = helper.events_named(event, 0.5)
        checks.expect(bool(answer and answer.get('ok')) and event not in before and len(after) >= 1,
                      f'{op}: its first event follows its answer', f'events before the answer {before}, {len(after)} after')
    checks.expect(helper.exit_code() == 0, 'watch order session exit', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'watch order session validate.check', problem)


def own_input_checks(exe, checks, trusted):
    """input.watch's `own` of a person's click: the replay window (ac-helper-testwindow) posts a press without control.act's
    marker on its own empty area, under no window of own_pids, and again under a transparent window that lets clicks
    through, a level above it (ac-helper-testwindow cover), whose process is own_pids: neither is own; with the window's
    process in own_pids the covered click is. Both windows sit above resident desktop overlays (ac-helper-testwindow
    raised). Needs the Accessibility grant; prints a note and checks nothing without."""
    if not trusted:
        print('note: no Accessibility grant; input.watch own on the replay window is not checked', flush=True)
        return
    started = []

    def start(*args):
        process = subprocess.Popen([str(TEST_WINDOW), *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                   encoding='utf-8', errors='replace')
        started.append(process)
        ready, _, _ = select.select([process.stdout], [], [], 10)
        first = process.stdout.readline().split() if ready else []
        return process, int(first[0]) if len(first) == 2 else 0

    helper = Helper(exe)
    helper.request(win.HELLO)
    n = 1

    def ask(op, params):
        nonlocal n
        n += 1
        return helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}

    def bounds(pid):
        for _ in range(20):
            listed = ask('windows.list', {'pid': pid}).get('result', {}).get('windows', [])
            if listed:
                return listed[0]['bounds']
            helper.events_named('input.activity', 0.1)  # the window server lists a window a moment after it shows
        return None

    def check_click(window, at, own_pids, expected, label):
        ask('input.watch', {'enabled': True, 'own_pids': own_pids})
        helper.events_named('input.activity', 0.2)
        window.stdin.write(f'click {at[0]} {at[1]}\n')
        window.stdin.flush()
        # The window acknowledges after posting the press and release. The watch is global, so a
        # second click can arrive too. Require a press and reject any inconsistent attribution.
        ready, _, _ = select.select([window.stdout], [], [], 1.0)
        posted = bool(ready) and window.stdout.readline().strip() == 'done'
        downs = []
        deadline = time.monotonic() + 1.0
        while posted and not downs and (left := deadline - time.monotonic()) > 0:
            downs = [e.get('own') for e in helper.events_named('input.activity', min(0.1, left))
                     if e.get('kind') == 'mouse_down']
        ask('input.watch', {'enabled': False})
        checks.expect(posted and bool(downs) and all(value is expected for value in downs), label,
                      f'posted {posted}, mouse_down own {downs}')

    try:
        window, pid = start('raised')
        frame = bounds(pid) if pid else None
        if not checks.expect(frame is not None, 'the replay window starts and is listed', f'pid {pid}'):
            return
        # The panel's empty area between its text field and its title bar.
        at = (frame['x'] + 160, frame['y'] + frame['height'] - 84)
        check_click(window, at, [os.getpid()], False, "a click on another process's window is not own")
        _, covering = start('cover')
        over = bounds(covering) if covering else None
        if not checks.expect(over is not None and over['x'] <= at[0] < over['x'] + over['width'] and over['y'] <= at[1] < over['y'] + over['height'],
                             'the click-through window shows over the click', f'bounds {over}'):
            return
        check_click(window, at, [covering], False, "a click through a transparent window in own_pids is not own")
        check_click(window, at, [pid], True, "a click through that window to a window in own_pids is own")
    finally:
        status = helper.exit_code()
        for process in started:
            process.stdin.close()
            process.wait(10)
    checks.expect(status == 0, 'own input session exit', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'own input session validate.check', problem)


def inner_action_checks(exe, checks, trusted):
    """input.actions' target of a person's click on a text element inside the replay window's password field: no label and
    no value length; inside its plain field it has both. The window (ac-helper-testwindow raised, above resident desktop
    overlays) posts the press on an empty strip whose AX hit test answers that element, so the keyboard stays where it is.
    Needs the Accessibility grant; prints a note and checks nothing without."""
    if not trusted:
        print('note: no Accessibility grant; input.actions inside the password field is not checked', flush=True)
        return
    window = subprocess.Popen([str(TEST_WINDOW), 'raised'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                              encoding='utf-8', errors='replace')

    def tell(command):
        window.stdin.write(command + '\n')
        window.stdin.flush()
        ready, _, _ = select.select([window.stdout], [], [], 10)
        return window.stdout.readline().strip() if ready else ''

    helper = Helper(exe)
    try:
        ready, _, _ = select.select([window.stdout], [], [], 10)
        first = window.stdout.readline().split() if ready else []
        pid = int(first[0]) if len(first) == 2 else 0
        helper.request(win.HELLO)
        n = 1

        def ask(op, params):
            nonlocal n
            n += 1
            return helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': params}) or {}

        frame = None
        for _ in range(20):
            listed = ask('windows.list', {'pid': pid}).get('result', {}).get('windows', []) if pid else []
            if listed:
                frame = listed[0]['bounds']
                break
            helper.events_named('input.action', 0.1)  # the window server lists a window a moment after it shows
        if not checks.expect(frame is not None, 'the replay window starts and is listed for input.actions', f'pid {pid}'):
            return
        # The strip above the button, 8 points below the top of the panel's content.
        at = (frame['x'] + 55, frame['y'] + frame['height'] - 82)
        targets = {}
        ask('input.actions', {'enabled': True})
        for parent in ('secret', 'field'):
            posted = tell(f'focus inner {parent}') == 'done' and tell(f'click {at[0]} {at[1]}') == 'done'
            clicks, deadline = [], time.monotonic() + 1.0
            while posted and not clicks and (left := deadline - time.monotonic()) > 0:
                clicks = [e.get('target') or {} for e in helper.events_named('input.action', min(0.1, left))
                          if e.get('kind') == 'click' and e.get('pid') == pid]
            targets[parent] = clicks[0] if clicks else {}
        ask('input.actions', {'enabled': False})
        hidden, shown = targets['secret'], targets['field']
        checks.expect(hidden.get('role') == 'AXTextField' and hidden.get('label', '') is None and hidden.get('value_length', 0) is None
                      and 'value' not in hidden
                      and shown.get('role') == 'AXTextField' and shown.get('label') == 'c12 inner' and shown.get('value_length') == 16
                      and 'value' not in shown,
                      'input.actions names no label of a click inside a password field, and names it inside a plain field',
                      f'inside the password field {shape(hidden)!r:.200}, inside the field {shape(shown)!r:.200}')
    finally:
        status = helper.exit_code()
        window.stdin.close()
        window.wait(10)
    checks.expect(status == 0, 'inner action session exit', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'inner action session validate.check', problem)


def voice_probe_checks(exe, checks):
    """ptt.typed and speech.download without a key pressed or a model downloaded: with AC_HELPER_PTT_PROBE right_option's
    poll reads a scripted hold with a key typed inside it; with AC_HELPER_DOWNLOAD_PROBE speech.fetch, of a locale
    SpeechTranscriber lacks, sends one speech.download before its answer, and none after it."""
    os.environ.update(AC_HELPER_PTT_PROBE='1', AC_HELPER_DOWNLOAD_PROBE='1')
    try:
        helper = Helper(exe)
    finally:
        del os.environ['AC_HELPER_PTT_PROBE'], os.environ['AC_HELPER_DOWNLOAD_PROBE']
    helper.request(win.HELLO)
    got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'ptt.register', 'params': {'combo': 'right_option'}}) or {}
    names, deadline = [], time.monotonic() + 1.0
    while (left := deadline - time.monotonic()) > 0:
        line = helper.next_line(left)
        if line and 'event' in json.loads(line):
            names.append(json.loads(line)['event'])
    checks.expect(got.get('result') == {'registered': True} and names == ['ptt.down', 'ptt.typed', 'ptt.up'],
                  'ptt.typed comes once between ptt.down and ptt.up of a right_option hold with a key typed', f'events {names}')
    helper.request({'v': PROTOCOL, 'id': 3, 'op': 'ptt.unregister', 'params': {}})
    line = json.dumps({'v': PROTOCOL, 'id': 4, 'op': 'speech.fetch', 'params': {'session': 'd-1', 'locale': 'xx-YY'}},
                      separators=(',', ':'))
    helper.transcript.append(line + '\n')
    helper.send(line.encode('utf-8') + b'\n')
    before, answer, deadline = [], None, time.monotonic() + 5
    while answer is None and (left := deadline - time.monotonic()) > 0:
        got = helper.next_line(left)
        if not got:
            break
        message = json.loads(got)
        if 'event' in message:
            before.append(message)
        else:
            answer = message
    after = helper.events_named('speech.download', 0.5)
    checks.expect((answer or {}).get('error', {}).get('code') == 'locale_unsupported' and after == []
                  and [(m['event'], m['data']) for m in before] == [('speech.download', {'session': 'd-1', 'fraction': 0.5, 'completed': 1, 'total': 2})],
                  'speech.download comes before speech.fetch\'s answer and not after it', f'before {before}, {len(after)} after')
    checks.expect(helper.exit_code() == 0, 'voice probe session exit', '')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, 'voice probe session validate.check', problem)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--exe', type=Path, default=EXE)
    args = parser.parse_args(argv)
    if not args.exe.is_file():
        print(f'HELPER-MAC: FAIL no helper at {args.exe}; run swift build -c release in app/helpers/mac')
        return 1
    # Inherited by every helper this replay starts.
    os.environ['AC_HELPER_PASTEBOARD'] = f'c12-replay-{os.getpid()}'
    os.environ['AC_HELPER_MIC_SYNTHETIC'] = '1'
    checks = win.Checks()
    CONTROL_DIR.append(tempfile.mkdtemp(prefix='c12-'))
    trusted = read_grants(args.exe)
    print(f'note: Accessibility {"granted" if trusted else "not granted"}; the AX ops are checked '
          f'{"for their answers" if trusted else "for permission_denied"}; Screen Recording '
          f'{GRANTS.get("screenRecording")}, Input Monitoring {GRANTS.get("inputMonitoring")}', flush=True)
    try:
        replay_ok(args.exe, checks, trusted)
        win.replay_bad(args.exe, checks)
        win.edge_cases(args.exe, checks)
        session_checks(args.exe, checks, trusted)
        protocol_error_checks(args.exe, checks)
        media_checks(args.exe, checks)
        silence_checks(args.exe, checks)
        first_capture_checks(args.exe, checks)
        stream_checks(args.exe, checks)
        denied_checks(args.exe, checks)
        watch_order_checks(args.exe, checks, trusted)
        own_input_checks(args.exe, checks, trusted)
        inner_action_checks(args.exe, checks, trusted)
        voice_probe_checks(args.exe, checks)
        control_checks(args.exe, checks)
        window_checks(args.exe, checks, trusted)
        ax_watch_checks(args.exe, checks, trusted)
        window_text_checks(args.exe, checks, trusted)
    except Exception as e:
        # The exception's text may hold what a helper read: its type only.
        print(f'HELPER-MAC: FAIL {type(e).__name__} after {checks.total} checks')
        raise
    finally:
        shutil.rmtree(CONTROL_DIR[0], ignore_errors=True)
    print(f'HELPER-MAC: {checks.total} checks, {checks.failed} failed')
    return 1 if checks.failed else 0


if __name__ == '__main__':
    sys.exit(main())
