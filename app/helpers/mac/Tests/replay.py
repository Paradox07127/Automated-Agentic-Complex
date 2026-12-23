"""Replays the C12 fixtures against the macOS ac-helper and checks what only the real process shows.

Usage: python3 -I app/helpers/mac/Tests/replay.py [--exe PATH]   (after swift build -c release in app/helpers/mac)

The session, bad-fixture and edge-case checks are the Windows helper's (app/helpers/windows/tests/replay.py, imported).
Nothing on this Mac changes and no other program's window is read: aim() points each request away from them,
permissions.request and terminal.focus are never sent, the clipboard is a private pasteboard (AC_HELPER_PASTEBOARD), the
microphone a synthetic tone (AC_HELPER_MIC_SYNTHETIC), and control.act records its input (AC_HELPER_INPUT_RECORD). The
windows it opens are ac-helper-testwindow's, which never take the focus. The checks of the AX ops on that window need the
Accessibility grant and print a note without it. Failure lines print result shapes, never what was read. Ends with
`HELPER-MAC: <n> checks, <m> failed`; exits 1 when one failed.
"""
import argparse
import base64
import contextlib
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
# They may show a system prompt or bring a terminal to the front.
NOT_SENT = {'permissions.request', 'terminal.focus'}
OFF_SCREEN = {'x': -100000, 'y': -100000}
ABSENT_WINDOW = 2147483000
# A combo nobody uses, held for well under a second; command+space and the fixtures' others belong to the user.
REPLAY_COMBO = 'control+option+shift+command+f12'
SYNTHETIC_RMS = 0.25 / 2 ** 0.5  # the synthetic tone's amplitude over the square root of 2
GRANTS = {}  # permissions.status as the replay's helpers see it
CONTROL_DIR = []  # the private directory of control.listen's endpoint, made by main()


def granted(kind):
    return GRANTS.get(kind) == 'granted'


def code(got):
    return got.get('error', {}).get('code')


class Helper(win.Helper):
    """win.Helper whose request() skips the events before the answer; they stay in the transcript."""

    last_id = 1  # hello's

    def ask(self, op, params):
        self.last_id += 1
        return self.request({'v': PROTOCOL, 'id': self.last_id, 'op': op, 'params': params}) or {}

    def events_named(self, name, wait):
        """The `name` events that arrived within `wait` seconds, as data dicts; other lines stay in the transcript."""
        seen, deadline = [], time.monotonic() + wait
        while (left := deadline - time.monotonic()) > 0:
            got = self.next_line(left)
            if got and json.loads(got).get('event') == name:
                seen.append(json.loads(got)['data'])
        return seen

    def request(self, message, timeout=None):
        self.send_request(message)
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


@contextlib.contextmanager
def session(exe, checks, label, env=None):
    """A helper after its hello, whose exit code and transcript are checked at the end."""
    helper = Helper(exe, env={**os.environ, **(env or {})})
    helper.request(win.HELLO)
    try:
        yield helper
    finally:
        status = helper.exit_code()
    checks.expect(status == 0, f'{label} exit', f'exit {status}, stderr {b"".join(helper.stderr)[-200:]!r}')
    problem = win.validate.check(helper.transcript, win.SPEC)
    checks.expect(problem is None, f'{label} validate.check', problem)


@contextlib.contextmanager
def test_window():
    """ac-helper-testwindow as (process, pid, window id, tell), `tell` giving its answer to a line of stdin."""
    window = subprocess.Popen([str(TEST_WINDOW)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')

    def line():
        ready, _, _ = select.select([window.stdout], [], [], 10)
        return window.stdout.readline().strip() if ready else ''

    def tell(command):
        window.stdin.write(command + '\n')
        window.stdin.flush()
        return line()

    try:
        pid, wid = map(int, line().split())
        yield window, pid, wid, tell
    finally:
        if not window.stdin.closed:
            window.stdin.close()
        window.wait(10)


def read_grants(exe):
    helper = Helper(exe)
    helper.request(win.HELLO)
    GRANTS.update(helper.ask('permissions.status', {}).get('result', {}))
    helper.exit_code()
    return granted('accessibility')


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
    elif op == 'ax.hit_chain' or op == 'windows.at_point' and params.get('include_titles'):
        params['point'] = OFF_SCREEN
    elif op.startswith('ax.') and op != 'ax.overlays' and (op != 'ax.watch' or params.get('pid') is not None):
        params['pid'] = os.getpid()
    elif op == 'attention.sample':
        params.pop('include_titles', None)
    elif op == 'browser.front_tab':
        params['app_id'] = ABSENT_APP
    elif op in ('capture.window', 'ocr.recognize') and 'window_id' in params:
        params['window_id'] = ABSENT_WINDOW
    elif op in ('stream.start', 'control.observe'):
        params.update(pid=os.getpid(), window_id=ABSENT_WINDOW)
    elif op == 'desktop.start':
        params['displays'] = [ABSENT_WINDOW]  # no display has this id: nothing of the screen is captured
    elif op == 'mic.start':
        params['transcribe'] = False  # the synthetic tone, with no recognizer behind it
    elif op == 'speech.fetch':
        params['locale'] = 'xx-YY'  # SpeechTranscriber has none: nothing is downloaded
    elif op == 'ptt.register' and params['combo'] != 'right_option':
        params['combo'] = REPLAY_COMBO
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


def replay_ok(exe, checks):
    """Every ok-*.ndjson, whose answers validate.check reads: an op this Mac has succeeds or answers one of its own
    errors, and nothing private comes that was not asked for."""
    for path in sorted((C12 / 'examples').glob('ok-*.ndjson')):
        helper = Helper(exe)
        for request in win.requests_of(path):
            op = request['op']
            if op in NOT_SENT:
                continue
            request = aim(request, helper)
            name = f'{path.name} {request["id"]} {op}'
            got = helper.request(request)
            if not checks.expect(got is not None, name, 'no answer'):
                break
            result = got.get('result', {})
            # The Windows helper's fixtures ask for more frames a second than macOS gives.
            allowed = win.SPEC['ops'][op].get('errors', []) + ['bad_request'] * (op == 'stream.start')
            checks.expect(got['ok'] or code(got) in (allowed if op in IMPLEMENTED else ['unsupported']), f'{name} answers',
                          f'error {got.get("error")!r:.300}')
            if op == 'hello':
                checks.expect(set(result['ops']) == SESSION | IMPLEMENTED, f'{name} lists the ops of this Mac', f'ops {result["ops"]}')
            elif op == 'windows.list':
                checks.expect(result['windows'] and all('title' not in w and 'app_name' not in w for w in result['windows']),
                              f'{name} lists windows and reads no titles', f'{len(result["windows"])} windows')
            elif op == 'clipboard.read':
                checks.expect(result['items'] == [], f'{name} reads the private pasteboard, not the user\'s', f'{len(result["items"])} items')
            elif op == 'attention.sample':
                front = result.get('front') or {}
                checks.expect('title' not in (front.get('window') or {}) and 'focused_window_title' not in front,
                              f'{name} reads no titles', f'result {shape(result)}')
        status = helper.exit_code()
        checks.expect(status == 0, f'{path.name} exit', f'exit code {status}')
        problem = win.validate.check(helper.transcript, win.SPEC)
        checks.expect(problem is None, f'{path.name} validate.check', problem)


def media_checks(exe, checks):
    """The synthetic microphone and the push-to-talk key: one session at a time, none after its stop, a transcript from the
    recognizer, a combo another helper holds. Nothing heard is printed."""
    with session(exe, checks, 'media session') as helper:
        ask = helper.ask
        got = ask('mic.start', {'session': 'm-1', 'locale': 'zh-CN', 'transcribe': False, 'level_events': True, 'device': 'c12-replay-absent'})
        checks.expect(got.get('ok') is True, 'mic.start of the synthetic tone, an absent input asked for', f'answer {shape(got)!r:.200}')
        got = ask('mic.start', {'session': 'm-2', 'locale': 'zh-CN', 'transcribe': False})
        checks.expect(code(got) == 'mic_busy', 'a second mic.start answers mic_busy', f'answer {shape(got)!r:.200}')
        levels = helper.events_named('mic.level', 1.0)
        checks.expect(levels and all(d['session'] == 'm-1' and abs(d['rms'] - SYNTHETIC_RMS) < 0.01 for d in levels),
                      'mic.level reports the tone', f'{len(levels)} levels, {levels[:2]}')
        checks.expect(code(ask('mic.stop', {'session': 'm-2'})) == 'not_recording', 'mic.stop of another session leaves this one', '')
        got = ask('mic.stop', {'session': 'm-1', 'discard': True})
        checks.expect(got.get('result', {}).get('text') == '' and got['result']['duration_ms'] >= 900,
                      'mic.stop with discard answers no text and the duration', f'answer {shape(got)!r:.200}')
        checks.expect(helper.events_named('mic.level', 0.3) == [], 'no mic.level after mic.stop', '')
        ready = ask('speech.model', {'locale': 'en-US'}).get('result', {}).get('state') == 'ready'
        got = ask('mic.start', {'session': 'm-4', 'locale': 'en-US'})
        checks.expect(got.get('ok') is True if ready else code(got) == 'model_missing',
                      'mic.start with the recognizer, or model_missing while speech.model says so', f'answer {shape(got)!r:.200}')
        if ready:
            checks.expect(ask('mic.stop', {'session': 'm-4'}).get('ok') is True, 'mic.stop waits for the transcript', '')

        checks.expect(ask('ptt.register', {'combo': REPLAY_COMBO}).get('ok') is True, 'ptt.register', '')
        with session(exe, checks, 'second helper') as other:
            got = other.ask('ptt.register', {'combo': REPLAY_COMBO})
            checks.expect(code(got) == 'hotkey_taken', 'ptt.register of a combo another helper holds answers hotkey_taken', f'answer {got!r:.200}')
            checks.expect(code(ask('ptt.register', {'combo': 'control+f99'})) == 'bad_hotkey', 'ptt.register of an unknown key', '')
            checks.expect(ask('ptt.unregister', {}).get('result') == {'unregistered': True}, 'a bad combo leaves the old one registered', '')
            checks.expect(other.ask('ptt.register', {'combo': REPLAY_COMBO}).get('ok') is True, 'the combo is free once unregistered', '')
        ask('mic.start', {'session': 'm-5', 'locale': 'en-US', 'transcribe': False})  # the exit code: it ends while recording

    with session(exe, checks, 'silence session', {'AC_HELPER_MIC_TONE_SECONDS': '1'}) as helper:
        helper.ask('mic.start', {'end_silence_ms': 800, 'no_speech_ms': 8000, 'session': 's', 'locale': 'en-US', 'transcribe': False})
        silences = helper.events_named('mic.silence', 3)
        checks.expect(silences == [{'session': 's', 'heard': True}], 'one mic.silence once the tone has stopped', f'events {silences}')


def stream_checks(exe, checks):
    """capture.window as a fresh helper's first request, which must not crash it, and stream.start and stream.stop on the
    replay's own window: frames after the answer, one of a change, none after the stop, stream.ended once the window closes.
    Frames are checked for their size only and dropped."""
    if not granted('screenRecording'):
        print('note: no Screen Recording grant; the captures are not checked', flush=True)
        return
    with test_window() as (window, pid, wid, tell), session(exe, checks, 'stream session') as helper:
        def listed(op, params):
            for _ in range(20):
                got = helper.ask(op, params)
                if code(got) != 'window_gone':
                    break
                time.sleep(0.1)  # the window server lists the panel a moment after it shows
            return got

        got = listed('capture.window', {'window_id': wid, 'max_long_side': 64})
        image = got.get('result', {}).get('image', {})
        size = win.image_size(base64.b64decode(image.get('data', '')), 'png')
        checks.expect(size == (image.get('width'), image.get('height')) and max(size) == 64, 'capture.window as the first request',
                      f'answer {shape(got)!r:.200}')
        got = helper.ask('stream.start', {'pid': os.getpid(), 'window_id': wid})
        checks.expect(code(got) == 'window_gone', 'stream.start of a window another process owns', f'answer {got!r:.200}')
        got = listed('stream.start', {'pid': pid, 'window_id': wid, 'max_side': 160})
        checks.expect(got.get('result') == {'window_id': wid, 'capturer_pid': helper.proc.pid, 'replaced': False},
                      'stream.start of the replay window, the helper capturing', f'answer {got!r:.200}')
        frames = helper.events_named('stream.frame', 2.5)
        frame = frames[0] if frames else {}
        size = win.image_size(base64.b64decode(frame.get('jpeg', '')), 'jpeg')
        checks.expect(size == (frame.get('width'), frame.get('height')) and max(size) <= 160,
                      'the first stream.frame is a whole JPEG within max_side', f'{len(frames)} frames, first {shape(frame)!r:.300}')
        tell(f'value c12 stream {time.monotonic()}')
        checks.expect(helper.events_named('stream.frame', 2.5), 'a new text in the window gives another stream.frame', '')
        got = helper.ask('stream.stop', {})
        tell('value c12 stopped')
        checks.expect(got.get('result') == {'stopped': True} and helper.events_named('stream.frame', 1.5) == [],
                      'nothing follows stream.stop', f'answer {got!r:.200}')
        helper.ask('stream.start', {'pid': pid, 'window_id': wid, 'max_fps': 0.5, 'max_side': 160})
        window.stdin.close()
        window.wait(10)
        ended = helper.events_named('stream.ended', 3)
        checks.expect(ended == [{'window_id': wid, 'reason': 'window_gone'}], 'the window closing gives stream.ended', f'events {ended}')


DENIED = ('AC_HELPER_AX_DENIED', 'AC_HELPER_SCREEN_DENIED', 'AC_HELPER_MIC_DENIED', 'AC_HELPER_INPUT_DENIED')


def denied_checks(exe, checks):
    """No grant, no read, on a Mac that may have the grants: the AC_HELPER_*_DENIED switches make the helper's checks of
    them fail. The real microphone stays closed: the grant check comes before it."""
    synthetic = os.environ.pop('AC_HELPER_MIC_SYNTHETIC')
    me = os.getpid()
    with session(exe, checks, 'no-grant session', dict.fromkeys(DENIED, '1')) as helper:
        os.environ['AC_HELPER_MIC_SYNTHETIC'] = synthetic
        for op, params in [
                ('ax.focused', {}), ('ax.focused', {'pid': me}), ('ax.dialog_buttons', {'pid': me}), ('ax.overlays', {}),
                ('ax.hit_chain', {'point': OFF_SCREEN}), ('ax.window_text', {'pid': me, 'level': 'focused'}),
                ('ax.window_tree', {'pid': me}), ('ax.selected_text', {'pid': me}), ('ax.video_rect', {'pid': me}),
                ('ax.watch', {'pid': me, 'notifications': ['focus']}), ('input.watch', {'enabled': True}), ('input.actions', {'enabled': True}),
                ('capture.window', {'window_id': ABSENT_WINDOW}), ('ocr.recognize', {'window_id': ABSENT_WINDOW}),
                ('stream.start', {'pid': me, 'window_id': ABSENT_WINDOW}), ('desktop.start', {'displays': [ABSENT_WINDOW]}),
                ('mic.start', {'session': 'denied', 'locale': 'en-US'}), ('ptt.register', {'combo': 'right_option'}),
                ('control.observe', {'pid': me, 'window_id': ABSENT_WINDOW, 'lifetime_ms': 60000}),
                ('control.act', {'snapshot_id': 'o-none-1', 'action': 'click', 'x': 1, 'y': 1})]:
            got = helper.ask(op, params)
            checks.expect(code(got) == 'permission_denied', f'{op} without the grant answers permission_denied', f'answer {got!r:.200}')
        for op, params in [('ax.watch', {'pid': None, 'notifications': []}), ('input.watch', {'enabled': False})]:
            checks.expect(helper.ask(op, params).get('ok') is True, f'{op} stops without the grant', '')
        result = helper.ask('attention.sample', {}).get('result', {})
        checks.expect(result.get('focus_role', 0) is None and result.get('capture_indicator', 0) is None,
                      'attention.sample without the grant leaves the AX fields null', f'result {shape(result)!r:.300}')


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
    """control.listen and control.respond over a socket in a private temporary directory: the modes of the directory and the
    socket, the token, a request and its answer, a client that hung up, one that sends too much or nothing, a desktop_cancel
    beside four requests waiting for their answers, and the socket gone after exit."""
    run = Path(CONTROL_DIR[0]) / 'run'
    endpoint, token = str(run / 'cc.sock'), 'a' * 64
    request = {'id': 'r1', 'session_id': 's', 'method': 'desktop_status', 'params': {}}

    def line(message, **changed):
        return json.dumps(dict(message, token=token, **changed)).encode('utf-8') + b'\n'

    with session(exe, checks, 'control session') as helper:
        for bad in ('run/cc.sock', f'{run}/{"s" * 120}.sock'):
            got = helper.ask('control.listen', {'endpoint': bad, 'token': token})
            checks.expect(code(got) == 'endpoint_unavailable', f'control.listen on {len(bad)} characters is refused', f'answer {got!r:.200}')
        got = helper.ask('control.listen', {'endpoint': endpoint, 'token': token})
        if not checks.expect(got.get('result') == {'endpoint': endpoint}, 'control.listen answers its endpoint', f'answer {got!r:.200}'):
            return
        modes = [stat.S_IMODE(os.lstat(p).st_mode) for p in (run, endpoint)]
        checks.expect(modes == [0o700, 0o600], 'control.listen makes a 0700 directory and a 0600 socket', f'modes {[oct(m) for m in modes]}')
        with session(exe, checks, 'other listener') as other:
            got = other.ask('control.listen', {'endpoint': endpoint})
            checks.expect(code(got) == 'already_running', 'the endpoint another helper holds is refused', f'answer {got!r:.200}')
        checks.expect(os.path.exists(endpoint), 'the other helper leaves the endpoint alone', '')

        for bad in ({}, {'token': 'wrong'}, {'token': 'a' * 63 + 'b'}, {'token': token + 'a'}, {'token': 42}):
            answer = reply(connect(endpoint, json.dumps({**request, **bad}).encode() + b'\n'))
            checks.expect(answer and json.loads(answer)['error']['code'] == 'unauthorized' and json.loads(answer)['id'] == 'r1'
                          and helper.events_named('control.request', 0.1) == [], 'a request without the token is refused', f'{answer!r:.200}')
        client = connect(endpoint, line(request))
        events = helper.events_named('control.request', 1)
        if checks.expect([e['request'] for e in events] == [request], 'control.request carries the request without the token', f'{events!r:.200}'):
            response = {'id': 'r1', 'result': {'enabled': False}}
            got = helper.ask('control.respond', {'conn': events[0]['conn'], 'response': response})
            answer = reply(client)
            checks.expect(got.get('ok') is True and answer and answer.count(b'\n') == 1 and json.loads(answer) == response,
                          'control.respond writes the answer and closes the connection', f'answer {got!r:.100}, reply {answer!r:.100}')
            got = helper.ask('control.respond', {'conn': events[0]['conn'], 'response': response})
            checks.expect(code(got) == 'conn_gone', 'a second control.respond answers conn_gone', f'answer {got!r:.200}')
        answer = reply(connect(endpoint, b'{"id":"' + b'0' * 70000))
        checks.expect(answer == b'', 'a line over 64 KiB is closed without an answer', f'reply {answer!r:.100}')
        silent = [connect(endpoint) for _ in range(4)]
        helper.events_named('control.request', 0.3)
        started = time.monotonic()
        answer = reply(connect(endpoint))
        checks.expect(answer == b'' and time.monotonic() - started < 1.5, 'a fifth connection at once is closed at once', f'reply {answer!r:.100}')
        checks.expect([reply(c) for c in silent] == [b''] * 4, 'connections that send nothing are closed after their read timeout', '')
        waiting = [connect(endpoint, line(request, id=f'w{k}')) for k in range(4)]
        events = helper.events_named('control.request', 1)
        waiting.append(connect(endpoint, line(request, id='c', method='desktop_cancel')))
        late = helper.events_named('control.request', 1)
        checks.expect(len(events) == 4 and [e['request']['method'] for e in late] == ['desktop_cancel'],
                      'a desktop_cancel beside four requests waiting for their answers reaches the main process',
                      f'{len(events)} waiting, then {late!r:.200}')
        for client in waiting:
            client.close()
        helper.events_named('control.request', 0.3)
        got = helper.ask('control.respond', {'conn': events[0]['conn'] if events else 99, 'response': {}})
        checks.expect(code(got) == 'conn_gone', 'control.respond to a connection that hung up answers conn_gone', f'answer {got!r:.200}')
    checks.expect(not os.path.exists(endpoint), 'exit removes the endpoint', '')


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
        replay_ok(args.exe, checks)
        win.replay_bad(args.exe, checks)
        win.edge_cases(args.exe, checks)
        media_checks(args.exe, checks)
        stream_checks(args.exe, checks)
        denied_checks(args.exe, checks)
        control_checks(args.exe, checks)
        own_input_checks(args.exe, checks, trusted)
        inner_action_checks(args.exe, checks, trusted)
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
