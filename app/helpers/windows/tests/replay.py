"""Replays the C12 fixtures against ac-helper.exe and checks on this desktop what a user would notice.

Usage: python -I app/helpers/windows/tests/replay.py   (after build.bat; winhost.py test helper-win --interactive)

Run one at a time and keep the hands off meanwhile: it opens windows of its own, aims every request at them and needs
them in front. No input is sent: a helper asked to click or type runs with AC_HELPER_INPUT_RECORD, which writes the
input to stderr instead. Without a visible desktop (ssh) the DESKTOP scenarios are skipped. The speech model stays in
MODELS; the first run downloads it. app/helpers/mac/Tests/replay.py imports this file on macOS, so nothing here may need
Windows at import. Ends with `HELPER-WIN: <n> checks, <k> skipped, <m> failed`; exits 1 when one failed.
"""
import base64
import contextlib
import ctypes
import http.server
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import wave

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
C12 = REPO / 'protocol/C12-platform-helper'
EXE = REPO / '.local/build/helper-windows/ac-helper.exe'
SESSION = {'hello', 'cancel', 'shutdown'}
MODELS = REPO / '.local/cache/helper-models'
MODEL_DIR = 'sensevoice-c71f0ce0'  # ops_voice.cpp's model_dir under AC_HELPER_MODELS_DIR
# bad-* fixtures whose rule the helper enforces, with the error code of the last request.
BAD_CODES = {'bad-before-hello.ndjson': 'not_ready', 'bad-unknown-op.ndjson': 'unknown_op',
             'bad-missing-param.ndjson': 'bad_request', 'bad-one-of.ndjson': 'bad_request'}
# The ok-* fixtures' requests that Windows refuses, by file and id; their snapshot ids are of no live snapshot.
REFUSED = {('ok-capture-ocr', 3): 'window_gone', ('ok-control', 4): 'conn_gone', ('ok-control', 5): 'stale_snapshot',
           ('ok-control', 6): 'stale_snapshot', ('ok-control', 8): 'stale_snapshot', ('ok-control', 9): 'stale_snapshot',
           ('ok-control', 10): 'element_required', ('ok-control', 11): 'conn_gone', ('ok-control', 12): 'action_refused',
           ('ok-control', 13): 'stale_snapshot', ('ok-stream', 4): 'bad_request', ('ok-stream', 5): 'window_gone',
           ('ok-voice', 5): 'bad_hotkey', ('ok-voice', 11): 'not_recording', ('ok-windows-helper', 7): 'stale_snapshot',
           ('ok-windows-helper', 9): 'bad_hotkey', ('ok-windows', 7): 'window_gone'}
GONE = 2147483647  # no window's id
INPUT_MARKER = 0x44464355  # win32.h's kInputMarker


def load_validate():
    spec = importlib.util.spec_from_file_location('c12_validate', C12 / 'validate.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


validate = load_validate()
SPEC = validate.load_spec()
PROTOCOL = SPEC['protocol']
HELLO = {'v': PROTOCOL, 'id': 1, 'op': 'hello', 'params': {'protocol': PROTOCOL, 'client': 'replay'}}


class Checks:
    def __init__(self):
        self.total = self.skipped = self.failed = 0

    def expect(self, ok, name, detail=''):
        self.total += 1
        if not ok:
            self.failed += 1
            # ASCII: the console session's stdout is cp1252.
            print(ascii(f'FAIL {name}: {detail}')[1:-1], flush=True)
        return ok

    def skip(self, why):
        self.skipped += 1
        print(ascii(f'SKIP {why}')[1:-1], flush=True)


class Helper:
    """One helper process; transcript holds both directions in order, as validate.check wants them."""

    def __init__(self, exe, env=None):
        self.proc = subprocess.Popen([str(exe)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     env=env)
        self.lines = queue.Queue()
        self.stderr, self.transcript, self.events = [], [], []
        self.answered = {}  # of start's requests, by id
        self.last_id = 1  # HELLO's
        threading.Thread(target=self._read, daemon=True).start()
        self._errors = threading.Thread(target=lambda: self.stderr.extend(self.proc.stderr), daemon=True)
        self._errors.start()

    def _read(self):
        for raw in self.proc.stdout:
            self.lines.put(raw.decode('utf-8'))
        self.lines.put(None)

    def send(self, data):
        try:
            self.proc.stdin.write(data)
            self.proc.stdin.flush()
        except OSError:
            pass  # it exited; the caller checks the exit code

    def next_line(self, timeout):
        try:
            line = self.lines.get(timeout=timeout)
        except queue.Empty:
            return None
        if line is not None:
            self.transcript.append(line)
        return line

    def send_request(self, message):
        line = json.dumps(message, ensure_ascii=False, separators=(',', ':')) + '\n'
        self.transcript.append(line)
        self.send(line.encode('utf-8'))

    def request(self, message, timeout=None):
        """The helper's answer to message, or None when it sent nothing in time."""
        self.send_request(message)
        op = SPEC['ops'].get(message.get('op'), {})
        while True:
            got = self.next_line(timeout or op.get('timeout_ms', 5000) / 1000 + 2)
            answer = json.loads(got) if got else None
            if not answer or 'event' not in answer:
                return answer
            self.events.append(answer)

    def pump(self, done, timeout):
        """Reads events and answers until done() is true, for up to timeout seconds; what done() gave last."""
        deadline = time.monotonic() + timeout
        while not (found := done()) and (left := deadline - time.monotonic()) > 0:
            message = json.loads(self.next_line(left) or '{}')
            if 'event' in message:
                self.events.append(message)
            elif message:
                self.answered[message['id']] = message
        return found

    def start(self, op, **params):
        """Sends a request and gives its id, for outcome."""
        self.last_id += 1
        self.send_request({'v': PROTOCOL, 'id': self.last_id, 'op': op, 'params': params})
        return self.last_id

    def outcome(self, request, timeout=10):
        """The request's result, or {'error': its code}."""
        got = self.pump(lambda: self.answered.get(request), timeout) or {'error': {'code': 'no answer'}}
        return got['result'] if got.get('ok') else {'error': got['error']['code']}

    def ask(self, op, **params):
        return self.outcome(self.start(op, **params), SPEC['ops'][op]['timeout_ms'] / 1000 + 2)

    def event(self, name, timeout=5, since=0, **data):
        """The data of the first event name after the first since events that has data in it, or None."""
        return self.pump(lambda: next((e['data'] for e in self.events[since:]
                                       if e['event'] == name and data.items() <= e['data'].items()), None), timeout)

    def exit_code(self, timeout=10):
        """Closes the helper's stdin, as the shell's end does, and waits for its exit; None when it stays."""
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            code = self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            code = None
        self._errors.join(5)
        return code


# MARK: the fixtures and the session's rules; the macOS replay runs these too

def requests_of(path):
    return [m for m in (json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip())
            if 'op' in m]


def refused_key(params, platform):
    """Whether ops.json's refused_keys of platform refuse the key action's key and modifiers."""
    modifiers = set(params.get('modifiers', []))
    return any(all(part in modifiers if part in ('cmd', 'ctrl', 'alt', 'shift') else part == params['key']
                   for part in entry.split('+')) for entry in SPEC['refused_keys'][platform])


def image_size(data, kind):
    """(width, height) of a whole PNG (signature, IHDR, IEND) or JPEG (SOI, SOF, EOI); None when data is not one."""
    if kind == 'png':
        if data[:8] != b'\x89PNG\r\n\x1a\n' or data[12:16] != b'IHDR' or data[-8:-4] != b'IEND':
            return None
        return struct.unpack('>II', data[16:24])
    if data[:2] != b'\xff\xd8' or data[-2:] != b'\xff\xd9':
        return None
    at = 2
    while at + 9 <= len(data) and data[at] == 0xFF:
        marker, length = data[at + 1], int.from_bytes(data[at + 2:at + 4], 'big')
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            height, width = struct.unpack('>HH', data[at + 5:at + 9])
            return width, height
        at += 2 + length
    return None


def replay_bad(exe, checks):
    for name, code in BAD_CODES.items():
        helper = Helper(exe)
        *first, last = requests_of(C12 / 'examples' / name)
        for request in first:
            helper.request(request)
        got = helper.request(last)
        checks.expect(got and got.get('error', {}).get('code') == code, f'{name} answers {code}', f'answer {got!r:.300}')
        checks.expect(helper.exit_code() == 0, f'{name} exit', 'not 0')


def edge_cases(exe, checks):
    """A line of max_line_bytes is read, one byte more ends the helper, and so does another protocol's hello."""
    limit = SPEC['max_line_bytes']
    head, tail = f'{{"v":{PROTOCOL},"id":2,"op":"screens.list","params":{{"pad":"'.encode(), b'"}}\n'
    for total, code in ((limit, 0), (limit + 1, 2)):
        helper = Helper(exe)
        helper.request(HELLO)
        helper.send(head + b'x' * (total - len(head) - len(tail)) + tail)
        got = helper.next_line(30)
        exit_code = helper.exit_code(30)
        checks.expect((got is not None and json.loads(got).get('ok') is True) == (code == 0) and exit_code == code,
                      f'a line of {total} bytes', f'answer {got!r:.200}, exit {exit_code}')
    helper = Helper(exe)
    got = helper.request(dict(HELLO, params={'protocol': PROTOCOL + 1, 'client': 'replay'}))
    exit_code = helper.exit_code()
    checks.expect(got and got.get('error', {}).get('code') == 'protocol_mismatch' and exit_code == 3,
                  'hello with another protocol answers protocol_mismatch and exits 3', f'answer {got!r:.200}, exit {exit_code}')


# MARK: the replay's windows

if os.name == 'nt':
    from ctypes import wintypes
    WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

    class WindowClass(ctypes.Structure):
        _fields_ = [('style', wintypes.UINT), ('proc', WNDPROC), ('extra', ctypes.c_int * 2), ('instance', wintypes.HANDLE),
                    ('icon', wintypes.HANDLE), ('cursor', wintypes.HANDLE), ('brush', wintypes.HANDLE),
                    ('menu', wintypes.LPCWSTR), ('name', wintypes.LPCWSTR)]

    kernel = ctypes.WinDLL('kernel32')
    kernel.GetModuleHandleW.restype = wintypes.HANDLE
    user = ctypes.WinDLL('user32', use_last_error=True)
    user.CreateWindowExW.restype = wintypes.HWND
    user.CreateWindowExW.argtypes = [wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD] + [ctypes.c_int] * 4 \
        + [wintypes.HWND, wintypes.HANDLE, wintypes.HANDLE, wintypes.LPVOID]
    user.DefWindowProcW.restype = user.SendMessageW.restype = ctypes.c_ssize_t
    user.DefWindowProcW.argtypes = user.SendMessageW.argtypes = user.PostMessageW.argtypes = [
        wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND] + [ctypes.c_int] * 4 + [wintypes.UINT]
    user.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
    user.GetForegroundWindow.restype = user.FindWindowW.restype = wintypes.HWND

# Win32 styles: WS_BORDER | WS_TABSTOP | ES_AUTOHSCROLL, with ES_PASSWORD, and ES_MULTILINE.
EDIT, PASSWORD, DOCUMENT = 0x00810080, 0x008100A0, 0x00810004
TABSTOP = 0x00010000


def soon(done, timeout=2):
    """Waits until done() is true; what it gave last."""
    deadline = time.monotonic() + timeout
    while not (found := done()) and time.monotonic() < deadline:
        time.sleep(0.05)
    return found


def rect(hwnd):
    r = wintypes.RECT()
    user.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(r))
    return {'x': r.left, 'y': r.top, 'width': r.right - r.left, 'height': r.bottom - r.top}


def centre(hwnd):
    r = rect(hwnd)
    return {'x': r['x'] + r['width'] // 2, 'y': r['y'] + r['height'] // 2}


def pid_of(hwnd):
    pid = wintypes.DWORD()
    user.GetWindowThreadProcessId(wintypes.HWND(hwnd), ctypes.byref(pid))
    return pid.value


def bring_front(hwnd):
    user.SetForegroundWindow(wintypes.HWND(hwnd))
    return soon(lambda: user.GetForegroundWindow() == hwnd)


class Window:
    """A top-level window of this process on a thread of its own, open for a with block. controls: {name: (window class,
    text, style, x, y, width, height, the control it is in)}, their handles after. clicks counts those of button."""

    flyout = False  # it hides once another window comes to the front
    slow = 0  # seconds until it answers UI Automation
    base = None  # main's window: it takes the front from one that closes, else the replay could not take it back

    def __init__(self, title, x=160, y=160, width=640, height=420, controls=None):
        self.title, self.place, self.wanted = title, (x, y, width, height), controls or {}
        self.controls, self.clicks, self.work = {}, 0, queue.SimpleQueue()
        ready = threading.Event()
        self.thread = threading.Thread(target=self._run, args=(ready,), daemon=True)
        self.thread.start()
        ready.wait(10)

    def _run(self, ready):
        ctypes.WinDLL('Msftedit.dll')  # registers RICHEDIT50W
        instance = kernel.GetModuleHandleW(None)
        self.proc = WNDPROC(self._message)
        user.RegisterClassW(ctypes.byref(WindowClass(proc=self.proc, instance=instance, brush=6, name=self.title)))
        self.hwnd = user.CreateWindowExW(0, self.title, self.title, 0x00CF0000, *self.place, None, None, instance, None)
        for name, (kind, text, style, x, y, width, height, *inside) in self.wanted.items():
            self.controls[name] = user.CreateWindowExW(
                0, kind, text, 0x50000000 | style, x, y, width, height,  # WS_CHILD | WS_VISIBLE
                self.controls[inside[0]] if inside else self.hwnd, None, instance, None)
        # Not ShowWindow: its first call in a process takes the launcher's STARTUPINFO, which may hide it.
        user.SetWindowPos(self.hwnd, None, 0, 0, 0, 0, 0x0057)  # shown, nothing else changed, not activated
        ready.set()
        message = wintypes.MSG()
        while user.GetMessageW(ctypes.byref(message), None, 0, 0) > 0:
            user.DispatchMessageW(ctypes.byref(message))
        user.UnregisterClassW(self.title, wintypes.HANDLE(instance))

    def _message(self, hwnd, message, wparam, lparam):
        if message == 0x8000:  # WM_APP: call's and post's
            self.work.get()()
            return 0
        if message == 0x0111 and not wparam >> 16 and lparam == self.controls.get('button'):  # WM_COMMAND, BN_CLICKED
            self.clicks += 1
        if message == 0x0006 and not wparam & 0xFFFF and self.flyout:  # WM_ACTIVATE, WA_INACTIVE
            user.ShowWindow(hwnd, 0)
        if message == 0x003D:  # WM_GETOBJECT
            time.sleep(self.slow)
        if message == 0x8001:  # its thread's keyboard focus
            return user.GetFocus() or 0
        if message == 0x0002 and hwnd == self.hwnd:  # WM_DESTROY
            user.PostQuitMessage(0)
        return user.DefWindowProcW(hwnd, message, wparam, lparam)

    def __enter__(self):
        return self

    def __exit__(self, *failure):
        if Window.base and user.GetForegroundWindow() == self.hwnd:
            bring_front(Window.base)
        user.PostMessageW(self.hwnd, 0x0010, 0, 0)  # WM_CLOSE
        self.thread.join(10)

    def hang(self, seconds):
        """The window's thread answers no message for seconds from now."""
        self.work.put(lambda: time.sleep(seconds))
        user.PostMessageW(self.hwnd, 0x8000, 0, 0)

    def focus(self, name):
        """Brings the window to the front, the keyboard focus on the control name with all of its text selected."""
        if not bring_front(self.hwnd):
            raise RuntimeError(f'{self.title} did not come to the front')
        self.work.put(lambda: user.SetFocus(wintypes.HWND(self.controls[name])))
        user.SendMessageW(self.hwnd, 0x8000, 0, 0)
        user.SendMessageW(self.controls[name], 0x00B1, 0, -1)  # EM_SETSEL
        time.sleep(0.2)

    def text(self, name):
        text = ctypes.create_unicode_buffer(1024)
        user.GetWindowTextW(wintypes.HWND(self.controls[name]), text, 1024)
        return text.value

    def write(self, name, text):
        user.SetWindowTextW(wintypes.HWND(self.controls[name]), text)


def other_app_main(mode):
    """The process of other_app: its window in front until stdin closes; locked, no other program may take the front and
    its thread answers nothing; slow, it answers UI Automation late."""
    window = Window('C12 replay other app', 900, 500, 240, 120)
    window.slow = 1.5 if mode == 'slow' else 0
    bring_front(window.hwnd)
    if mode == 'locked':
        user.LockSetForegroundWindow(1)
        window.hang(60)
    print(window.hwnd, flush=True)
    sys.stdin.read()
    if mode == 'locked':
        user.LockSetForegroundWindow(2)


@contextlib.contextmanager
def other_app(mode='open'):
    """The window of another process in front for the block."""
    child = subprocess.Popen([sys.executable, '-I', __file__, mode], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        hwnd = int(child.stdout.readline())
        if not soon(lambda: user.GetForegroundWindow() == hwnd):
            raise RuntimeError('the other app did not come to the front')
        yield hwnd
    finally:
        child.communicate(timeout=10)


@contextlib.contextmanager
def session(checks, label, **env):
    """A helper after its hello. After the block it ends once its stdin closes, and validate.check accepts its session."""
    helper = Helper(EXE, dict(os.environ, **env))
    try:
        helper.request(HELLO)
        yield helper
    except BaseException:
        helper.proc.kill()
        raise
    code = helper.exit_code()
    checks.expect(code == 0, f'{label}: the helper ends when its stdin closes', f'exit {code}')
    problem = validate.check(helper.transcript, SPEC)
    checks.expect(problem is None, f'{label}: validate.check', problem)


def bounds(helper, window):
    """The window's bounds as the helper gives them, without the shadow GetWindowRect counts."""
    return next(w['bounds'] for w in helper.ask('windows.list', pid=os.getpid())['windows'] if w['window_id'] == window.hwnd)


def observe(helper, window, **params):
    return helper.ask('control.observe', pid=os.getpid(), window_id=window.hwnd, lifetime_ms=60000, include_text=True, **params)


def aimed(seen, window, action, on=None, at=None, **params):
    """control.act's params for action on the element of the control on, or at the middle of the control at, as the
    observation seen shows the window."""
    origin = seen['target']['bounds']
    if on:
        own = rect(window.controls[on])
        own.update(x=own['x'] - origin['x'], y=own['y'] - origin['y'])
        params['element_id'] = next((e['element_id'] for e in seen['elements'] if e['bounds'] == own), 'none')
    if at:
        point = centre(window.controls[at])
        params.update(x=point['x'] - origin['x'], y=point['y'] - origin['y'])
    return dict(params, snapshot_id=seen['snapshot_id'], action=action)


def recorded(helper):
    """The input AC_HELPER_INPUT_RECORD kept back so far: ('key', vk, scan, flags) or ('mouse', flags, dx, dy, wheel). An
    input without INPUT_MARKER, which the helper would take for the user's, is only its line."""
    time.sleep(0.2)  # stderr is read on its own thread
    found = []
    for line in [line.decode() for line in helper.stderr if b'recorded input' in line]:
        numbers = [int(n, 0) for n in re.findall(r'=(-?(?:0x)?[0-9a-f]+)', line)]
        found.append(('key' if ' key ' in line else 'mouse', *numbers[:-2]) if numbers[-2] == INPUT_MARKER else line)
    return found


def silence(path, seconds=1):
    with wave.open(str(path), 'wb') as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(16000)
        out.writeframes(b'\0\0' * 16000 * seconds)
    return str(path)


# MARK: scenarios without a desktop

def fixtures(checks, scratch, desktop):
    """Every ok-* fixture's requests, aimed at a window of the replay's: each succeeds, or is refused as REFUSED says."""
    quiet = silence(scratch / 'fixtures.wav')
    ours = {name for name, op in SPEC['ops'].items() if 'windows' in op['platforms']}
    with Window('C12 replay fixtures') as window:
        for path in sorted((C12 / 'examples').glob('ok-*.ndjson')):
            with session(checks, path.name, AC_HELPER_MIC_WAV=quiet) as helper:
                for request in requests_of(path)[1:]:  # session has sent the hello
                    op, params = request['op'], request['params']
                    if op == 'permissions.request' and params['kind'] == 'microphone':
                        continue  # may show Windows' prompt
                    if 'window_id' in params:
                        params['window_id'] = GONE if params['window_id'] == 999 or op == 'windows.nudge' else window.hwnd
                    if params.get('pid'):
                        params['pid'] = os.getpid()
                    for name, value in (('pids', [helper.proc.pid]), ('app_id', 'c12-replay-absent.exe'),
                                        ('point', centre(window.hwnd)), ('window_bounds', rect(window.hwnd)),
                                        ('endpoint', rf'\\.\pipe\c12-replay-{helper.proc.pid}')):
                        if name in params:
                            params[name] = value
                    if params.get('combo') == 'control+option+space':
                        params['combo'] = 'control+option+shift+f10'  # which no program here holds
                    got = helper.request(request) or {}
                    code = got.get('error', {}).get('code')
                    want = REFUSED.get((path.stem, request['id'])) if op in ours else 'unsupported'
                    if desktop or want == 'unsupported':
                        checks.expect(got and code == want, f'{path.name} {request["id"]} {op} answers {want or "ok"}',
                                      f'answer {got!a:.300}')


def protocol(checks, scratch, desktop):
    """The session's rules, and what the helper needs to start."""
    replay_bad(EXE, checks)
    edge_cases(EXE, checks)
    found = re.findall(rb'[A-Za-z]:\\[^\0]{0,400}?\.pdb', EXE.read_bytes())
    checks.expect(not found, 'ac-helper.exe does not name the folder it was built in', found)
    with session(checks, 'start') as helper:
        using = subprocess.run(['tasklist', '/M', 'mfplat.dll', '/FO', 'CSV'], capture_output=True).stdout
        checks.expect(f'"{helper.proc.pid}"'.encode() not in using,
                      'the helper starts without Media Foundation, which Windows N lacks', using)


def crash(checks, scratch, desktop):
    """A helper that faults (AC_HELPER_FAULT) ends, with a line in helper.log that names the op and a minidump beside it."""
    log_path = scratch / 'helper.log'
    mode = kernel.SetErrorMode(0x0003)  # inherited: no Windows Error Reporting dialog, as the shell's job sets it
    try:
        with open(log_path, 'ab') as log:
            proc = subprocess.Popen([str(EXE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                                    env=dict(os.environ, AC_HELPER_FAULT='system.usage'))
    finally:
        kernel.SetErrorMode(mode)
    request = {'v': PROTOCOL, 'id': 2, 'op': 'system.usage', 'params': {'pids': []}}
    proc.stdin.write(f'{json.dumps(HELLO)}\n{json.dumps(request)}\n'.encode())
    proc.stdin.flush()  # and stays open: closed, it would end the helper before the fault
    try:
        code = proc.wait(30) & 0xFFFFFFFF
    except subprocess.TimeoutExpired:
        proc.kill()
        code = None
    proc.communicate()
    line = log_path.read_text(encoding='utf-8')
    dump = re.search(r'^ac-helper: crash exception code=0xC0000005 .* op=system\.usage.*?^ac-helper: crash dump=(\S+\.dmp)$', line, re.M | re.S)
    checks.expect(code == 0xC0000005 and dump and (scratch / dump[1]).read_bytes()[:4] == b'MDMP',
                  'a crash ends the helper and leaves its line and a minidump', f'exit {code}, helper.log {line!a:.400}')


def control_pipe(checks, scratch, desktop):
    """Only a client with the token control.listen was given gets a request through and an answer back."""
    name, token = rf'\\.\pipe\c12-replay-{os.getpid()}-control', 'a' * 64
    request = {'id': 'r1', 'session_id': 's1', 'method': 'desktop_status', 'params': {}}

    def client(message):
        """Sends message on the pipe from a thread; the list its answer goes to."""
        answers = []

        def run():
            with open(name, 'r+b', buffering=0) as pipe:
                pipe.write(json.dumps(message).encode() + b'\n')
                answers.append(json.loads(pipe.readline()))
        threading.Thread(target=run, daemon=True).start()
        return answers

    with session(checks, 'control pipe') as helper, session(checks, 'second control pipe') as second:
        got = helper.ask('control.listen', endpoint=name, token=token)
        checks.expect(got == {'endpoint': name}, 'control.listen', got)
        got = second.ask('control.listen', endpoint=name, token=token)
        checks.expect(got == {'error': 'already_running'}, 'no second helper takes the pipe', got)
        for wrong in ({}, {'token': 'b' * 64}):
            got = soon(lambda answers=client(dict(request, **wrong)): answers, 10)
            checks.expect(got and got[0].get('error', {}).get('code') == 'unauthorized',
                          f'a client with token {wrong} is refused', got)
        answers = client(dict(request, token=token))
        event = helper.event('control.request', 10) or {}
        checks.expect(event.get('request') == request and sum(e['event'] == 'control.request' for e in helper.events) == 1,
                      'only the request with the token goes through, without it', helper.events)
        helper.ask('control.respond', conn=event['conn'], response={'id': 'r1', 'result': {'enabled': True}})
        checks.expect(soon(lambda: answers, 10) == [{'id': 'r1', 'result': {'enabled': True}}], 'the client gets the answer',
                      answers)


def microphone(checks, scratch, desktop):
    """The real microphone is open from mic.start to mic.stop only; a WAV as the microphone (AC_HELPER_MIC_WAV) shows the
    end of a recording nobody speaks into and of one cancelled while it starts."""
    quiet = {'AC_HELPER_MIC_WAV': silence(scratch / 'quiet.wav')}
    for label, env in (('the default input', {}), ('a WAV', quiet)):
        with session(checks, label, **env) as helper, session(checks, 'microphone watcher') as watcher:
            def recording():
                clients = watcher.ask('attention.sample', include_audio=True)['audio_clients'] or []
                return any(c['pid'] == helper.proc.pid and c['running_input'] for c in clients)

            got = helper.ask('mic.start', session='m-1', locale='en-US', transcribe=False, level_events=True)
            if not env and got.get('error') in ('permission_denied', 'no_audio_device'):
                checks.skip(f'no usable microphone ({got["error"]}); only a WAV as the microphone is checked')
                continue
            level, opened = helper.event('mic.level', session='m-1'), bool(env) or soon(recording, 5)
            busy = helper.ask('mic.start', session='m-2', locale='en-US', transcribe=False)
            checks.expect(level and opened and busy == {'error': 'mic_busy'}, f'mic.start records from {label}',
                          f'answer {got}, level {level}, open {opened}, second start {busy}')
            stopped, seen = helper.ask('mic.stop', session='m-1'), len(helper.events)
            closed, late = soon(lambda: not recording(), 5), helper.event('mic.level', 1, since=seen)
            again = helper.ask('mic.start', session='m-3', locale='en-US', transcribe=False)
            checks.expect(stopped.get('session') == 'm-1' and closed and late is None and again.get('session') == 'm-3',
                          f'mic.stop gives {label} back', f'{stopped}, closed {closed}, level after it {late}, next {again}')
    with session(checks, 'quiet microphone', **quiet) as helper:
        # The WAV ends after a second, and nothing more comes from the microphone.
        started = time.monotonic()
        helper.ask('mic.start', session='q-1', locale='zh-CN', end_silence_ms=800, no_speech_ms=2000)
        heard = helper.event('mic.silence', 10)
        took = time.monotonic() - started
        got = helper.ask('mic.stop', session='q-1')
        checks.expect(heard == {'session': 'q-1', 'heard': False} and took >= 1.9 and got.get('text') == '',
                      'a recording nobody speaks into ends after no_speech_ms', f'event {heard} at {took:.1f} s, stop {got}')
    with session(checks, 'cancelled microphone', **quiet) as helper:
        request = helper.start('mic.start', session='c-1', locale='zh-CN')
        time.sleep(0.1)  # the recognizer loads
        helper.ask('cancel', target=request)
        got = helper.outcome(request)
        again = soon(lambda: helper.ask('mic.start', session='c-2', locale='zh-CN').get('session'), 30)
        stopped = helper.ask('mic.stop', session='c-2')
        checks.expect(got == {'error': 'cancelled'} and again == stopped.get('session') == 'c-2',
                      'a cancelled mic.start leaves no recording, and the next one records', f'{got}, {again}, {stopped}')


def models(checks, scratch, desktop):
    """A damaged model is noticed and deleted; one whose download breaks off is not taken; the mirror serves it when the
    first source is not there (AC_HELPER_MODEL_HOSTS)."""
    asked = []

    class Mirror(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append(self.path)
            data = (MODELS / MODEL_DIR / Path(self.path).name).read_bytes()
            self.send_response(200)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data[:len(data) // 2] if len(asked) == 1 else data)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Mirror)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(dir=MODELS.parent) as own, socket.socket() as closed:
        closed.bind(('127.0.0.1', 0))  # never listens
        folder = Path(own) / MODEL_DIR
        folder.mkdir()
        for file in (MODELS / MODEL_DIR).iterdir():
            os.link(file, folder / file.name)
        model = folder / 'model.int8.onnx'
        model.unlink()
        model.write_bytes(b'damaged')
        with session(checks, 'models', AC_HELPER_MODELS_DIR=own, AC_HELPER_MIC_WAV=silence(scratch / 'models.wav'),
                     AC_HELPER_MODEL_HOSTS=f'http://127.0.0.1:{closed.getsockname()[1]} http://127.0.0.1:{server.server_port}'
                     ) as helper:
            got = helper.ask('mic.start', session='d-1', locale='zh-CN')
            state = helper.ask('speech.model', locale='zh-CN')['state']
            checks.expect(got == {'error': 'model_missing'} and state == 'missing' and not model.exists(),
                          'a damaged model is deleted and asked for again', f'{got}, {state}')
            got = helper.ask('speech.fetch', session='d-2', locale='zh-CN')
            state = helper.ask('speech.model', locale='zh-CN')['state']
            checks.expect(got == {'error': 'download_failed'} and state == 'missing', 'a download that breaks off is no model',
                          f'{got}, {state}')
            got = helper.ask('speech.fetch', session='d-3', locale='zh-CN')
            progress = helper.event('speech.download', 0, session='d-3')
            recording = helper.ask('mic.start', session='d-4', locale='zh-CN')
            checks.expect(got == {'session': 'd-3'} and len(asked) == 2 and progress and recording.get('session') == 'd-4',
                          'the mirror serves the model when the first source is not there', f'{got}, {asked}, {recording}')
    server.shutdown()
    server.server_close()


# MARK: scenarios on the desktop

SECRETS = {name: f'c12-secret-{name}' for name in ('password', 'named', 'inner', 'document', 'nested')}
VISIBLE = 'c12-visible'


def secrets(checks, scratch, desktop):
    """No read of a window gives the text of a password edit, an edit labelled as one, an edit inside one or a document
    that holds one, whichever has the focus; a plain edit beside them is read."""
    me = os.getpid()
    controls = {'visible': ('EDIT', VISIBLE, EDIT, 8, 8, 200, 24),
                'password': ('EDIT', SECRETS['password'], PASSWORD, 8, 40, 200, 24),
                'label': ('STATIC', '密码', 0, 8, 72, 60, 24), 'named': ('EDIT', SECRETS['named'], EDIT, 72, 72, 200, 24),
                'outer': ('EDIT', 'x', PASSWORD, 8, 104, 280, 40), 'inner': ('EDIT', SECRETS['inner'], EDIT, 60, 6, 200, 24, 'outer'),
                'document': ('RICHEDIT50W', SECRETS['document'], DOCUMENT, 8, 152, 280, 100),
                'nested': ('EDIT', SECRETS['nested'], PASSWORD, 8, 40, 200, 24, 'document')}
    with Window('C12 replay secrets', controls=controls) as window, session(checks, 'secrets') as helper:
        def read(name):
            """Every read of the window with the focus on the control name: ax.selected_text, attention.sample, observe."""
            window.focus(name)
            area = bounds(helper, window)
            helper.ask('ax.focused', pid=me, check_selection=True)
            helper.ask('ax.hit_chain', point=centre(window.controls[name]))
            for level in ('window', 'focused'):
                helper.ask('ax.window_text', pid=me, level=level, window_bounds=area)
            helper.ask('ax.window_tree', pid=me, window_bounds=area)
            return (helper.ask('ax.selected_text', pid=me), helper.ask('attention.sample', guard_focus=True),
                    observe(helper, window, include_image=True))

        helper.ask('ax.watch', pid=me, notifications=['focus', 'value', 'selection'], read_selected_text=True, read_value=True)
        for name in SECRETS:
            selected, sample, seen = read(name)
            checks.expect(selected == {'text': None, 'refused': True}, f'the selection of {name} is refused', selected)
            if name in ('password', 'inner', 'nested'):
                checks.expect(sample['secure_input'] is True and sample['focus_clear'] is False and 'image' not in seen
                              and (seen == {'error': 'secure_input'} or name == 'inner'), f'the focus on {name} stops the pictures',
                              f'{sample["secure_input"]}, {sample["focus_clear"]}, {seen!a:.200}')
        since = len(helper.events)
        selected, sample, seen = read('visible')
        for element in seen['elements']:
            helper.ask('control.read', snapshot_id=seen['snapshot_id'], element_id=element['element_id'])
        event = helper.event('ax.notification', since=since, notification='focus') or {}
        checks.expect(selected == {'text': VISIBLE} and sample['secure_input'] is False and sample['focus_clear'] is True
                      and VISIBLE in seen['tree'] and (event.get('element') or {}).get('value') == VISIBLE,
                      'the plain edit beside them is read', f'{selected}, {seen["tree"]!a:.400}, event {event}')
        checks.expect(seen['image_sensitive'] is True and 'image' not in seen, 'no picture is taken of a window with a password edit')
        clicks = ' '.join('{x},{y}'.format(**centre(window.controls[name])) for name in ('visible', 'inner', 'password'))
        with session(checks, 'clicks on secrets', AC_HELPER_INPUT_PROBE=clicks) as clicker:
            clicker.ask('input.actions', enabled=True)
            clicker.ask('input.watch', enabled=True)
            clicker.pump(lambda: len(clicker.events) >= 3, 3)
            lengths = [e['data']['target'].get('value_length') for e in clicker.events if e['event'] == 'input.action']
            checks.expect(lengths == [len(VISIBLE), None, None], 'a click reports the length of a plain edit\'s text only',
                          clicker.events)
        leaked = [name for name, text in SECRETS.items() if any(text in line for line in helper.transcript + clicker.transcript)]
        checks.expect(not leaked, 'no answer or event holds a secret', leaked)


def keys(checks, scratch, desktop):
    """The user's keys (AC_HELPER_INPUT_PROBE's steps, no key is really down): Escape stops the agent and the agent's own
    does not; a session lock forgets the keys held at it and ends a push-to-talk hold."""
    def play(steps, *asks):
        """The names of the events that steps make after asks, with their kind and keys."""
        with session(checks, f'keys {steps}', AC_HELPER_INPUT_PROBE=steps) as helper:
            for op, params in asks:
                helper.ask(op, **params)
            helper.pump(lambda: False, 2)
            return [' '.join([e['event'], *(e['data'][k] for k in ('kind', 'key', 'keys') if k in e['data'])]) for e in helper.events]

    watch, actions = ('input.watch', {'enabled': True, 'escape': True}), ('input.actions', {'enabled': True})
    with Window('C12 replay keys', controls={'edit': ('EDIT', '', EDIT, 8, 8, 200, 24)}) as window:
        window.focus('edit')
        got = play('own 27 -27 65 -65 mouse', watch)
        checks.expect(got == [], 'the agent\'s own keys and clicks are not the user\'s', got)
        got = play('27 -27 mouse', watch)
        checks.expect(got == ['input.activity key escape', 'input.activity mouse_down'], 'the user\'s Escape and click are reported', got)
        got = play('65 -65 27 -27 mouse', ('input.watch', {'enabled': True, 'escape': True, 'presses_only': True}))
        checks.expect(got == ['input.activity mouse_down'], 'presses_only leaves the user\'s keys out', got)
        # Return 13, left Windows 91, right Alt 165. L, pressed at the lock screen, would make a shortcut with the Windows key.
        got = [e for e in play('13 -13 91 lock 76 -76', actions, ('input.watch', {'enabled': True})) if 'action' in e]
        checks.expect(got == ['input.action submit return'], 'keys held at a session lock are forgotten', got)
        got = [e for e in play('165 lock 165', ('ptt.register', {'combo': 'right_option'}), ('input.watch', {'enabled': True}))
               if 'ptt' in e]
        # The second hold ends though no release comes, as under a UAC prompt.
        checks.expect(got == ['ptt.down', 'ptt.up'] * 2, 'a push-to-talk hold ends at a lock, and once its key is up', got)


def windows(checks, scratch, desktop):
    """What the character stands on and follows: the window in front, the windows in order, the taskbar, a push."""
    me = os.getpid()
    with Window('C12 replay first') as first, Window('C12 replay second', 700, 220, 320, 240) as second, \
            session(checks, 'windows') as helper:
        def order():
            time.sleep(0.2)
            listed = [w['window_id'] for w in helper.ask('windows.list', pid=me)['windows']]
            return [hwnd for hwnd in listed if hwnd in (first.hwnd, second.hwnd)]

        helper.ask('workspace.watch', enabled=True)
        with other_app():
            got = helper.ask('apps.activate', pid=me)
            front = user.GetForegroundWindow() in (first.hwnd, second.hwnd)
        checks.expect(got == {'activated': True, 'pid': me} and front, 'apps.activate brings the app to the front', got)
        checks.expect(helper.event('workspace.changed', reason='front_app', front_pid=me), 'the app in front is reported',
                      helper.events)
        bring_front(second.hwnd)
        front = helper.ask('attention.sample', include_titles=True)['front']
        checks.expect(front['pid'] == me and front['window'].get('title') == second.title
                      and front['exe'] == front['window']['exe'] == Path(sys.executable).name, 'attention.sample reads the window in front',
                      front)
        checks.expect(order() == [second.hwnd, first.hwnd], 'windows.list is front to back', order())

        def moves(window, steps):
            """The geometry changes that steps moves of the window give, 10 ms apart, and the seconds it took."""
            helper.pump(lambda: False, 0.3)
            since, started, place = len(helper.events), time.monotonic(), rect(window.hwnd)
            for step in range(steps, 0, -1):
                user.SetWindowPos(window.hwnd, None, place['x'] + step - 1, place['y'], 0, 0, 0x0015)  # not sized, raised or activated
                helper.pump(lambda: False, 0.01)
            took = time.monotonic() - started
            helper.pump(lambda: False, 0.3)
            return sum(e['data'].get('reason') == 'geometry' for e in helper.events[since:]), took

        for front, behind in ((second, first), (first, second)):
            bring_front(front.hwnd)
            got, took = moves(front, 60)
            checks.expect(2 <= got <= took / 0.1 + 2, 'a move of the front window is told ten times a second', f'{got} in {took:.2f} s')
            got = moves(front, 2)[0], moves(behind, 5)[0]
            checks.expect(got == (2, 0), 'and where it ends, and no move of a window behind it', got)
        bring_front(second.hwnd)
        cloak = ctypes.c_int(1)
        ctypes.WinDLL('dwmapi').DwmSetWindowAttribute(wintypes.HWND(second.hwnd), 13, ctypes.byref(cloak), 4)  # DWMWA_CLOAK
        cloaked = order()
        cloak.value = 0
        ctypes.WinDLL('dwmapi').DwmSetWindowAttribute(wintypes.HWND(second.hwnd), 13, ctypes.byref(cloak), 4)
        style = user.GetWindowLongW(wintypes.HWND(second.hwnd), -20)
        user.SetWindowLongW(wintypes.HWND(second.hwnd), -20, style | 0x00080020)  # WS_EX_LAYERED | WS_EX_TRANSPARENT
        user.SetLayeredWindowAttributes(wintypes.HWND(second.hwnd), 0, 255, 2)
        checks.expect(cloaked == order() == [first.hwnd], 'windows.list leaves out a cloaked and a click-through window',
                      f'{cloaked}, {order()}')
        before = bounds(helper, first)
        got = helper.ask('windows.nudge', pid=me, window_id=first.hwnd, direction=1, expected=before, contact_y=before['y'] + 48)
        after = bounds(helper, first)
        checks.expect(got == {'moved': True} and after['x'] > before['x'] and after == dict(before, x=after['x']),
                      'a push moves the window sideways', f'{got}, {before}, {after}')
        screen = next(s for s in helper.ask('screens.list')['screens'] if s['primary'])
        bar, bottom = user.FindWindowW('Shell_TrayWnd', None), [r['y'] + r['height'] for r in (screen['frame'], screen['visible'])]
        checks.expect(screen.get('dock') == (rect(bar) if bar and bottom[1] < bottom[0] else None),
                      'screens.list gives the taskbar', screen)


LINES = {'latin': 'Replay text', 'cjk': '屏幕文字测试'}


def pictures(checks, scratch, desktop):
    """Pictures, text recognition and streams show the window asked for; one that forbids capture (SetWindowDisplayAffinity)
    is never captured; nothing follows stream.stop."""
    me = os.getpid()
    controls = {name: ('STATIC', text, 0, 24, 32 + 96 * k, 560, 80) for k, (name, text) in enumerate(LINES.items())}
    gdi = ctypes.WinDLL('gdi32')
    gdi.CreateFontW.restype = ctypes.c_ssize_t
    font = gdi.CreateFontW(-44, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 4, 0, 'Microsoft YaHei')
    with Window('C12 replay pictures', controls=controls) as window, session(checks, 'pictures') as helper:
        for control in window.controls.values():
            user.SendMessageW(control, 0x0030, font, 1)  # WM_SETFONT
        bring_front(window.hwnd)
        time.sleep(0.5)

        def shows(image, *lines):
            """Whether the image, read by ocr.recognize, holds lines in order."""
            text = helper.ask('ocr.recognize', image=image).get('text', '')
            at = [text.find(line) for line in lines]
            return -1 not in at and at == sorted(at)

        by_window = helper.ask('ocr.recognize', window_id=window.hwnd).get('text', '')
        checks.expect(all(line in by_window for line in LINES.values()), 'ocr.recognize reads the window\'s English and Chinese', by_window)
        got = helper.ask('capture.window', window_id=window.hwnd)
        checks.expect(shows(got['image'], *LINES.values()), 'capture.window is a picture of the window')

        got = helper.ask('stream.start', pid=me, window_id=window.hwnd)
        frame = helper.event('stream.frame') or {}
        checks.expect(got.get('window_id') == window.hwnd and frame.get('bounds') == bounds(helper, window)
                      and shows({'format': 'jpeg', 'width': frame['width'], 'height': frame['height'], 'data': frame['jpeg']},
                                *LINES.values()), 'stream.frame is a picture of the window', dict(frame, jpeg=None))
        since = len(helper.events)
        window.write('latin', 'Second words')
        frame = helper.event('stream.frame', since=since) or {}
        checks.expect(frame and shows({'format': 'jpeg', 'width': frame['width'], 'height': frame['height'], 'data': frame['jpeg']},
                                      'Second words'), 'a change in the window gives another stream.frame')
        helper.ask('stream.start', pid=me, window_id=window.hwnd, max_side=560)
        for width, height in ((901, 603), (700, 420)):
            window.write('latin', f'Width {width}')
            user.SetWindowPos(window.hwnd, None, 0, 0, width, height, 0x0016)  # not moved, raised or activated
            time.sleep(0.1)
            now = bounds(helper, window)
            frame = helper.event('stream.frame', bounds=now) or {}
            size = [frame.get('width'), frame.get('height')]
            checks.expect(frame and size == [560, round(560 * now['height'] / now['width'])]
                          and shows({'format': 'jpeg', 'width': size[0], 'height': size[1], 'data': frame['jpeg']}, f'Width {width}'),
                          'a smaller stream shows the whole of a resized window', f'{now}, {size}')
        helper.ask('stream.stop')
        since = len(helper.events)
        window.write('latin', 'Later words')
        checks.expect(helper.event('stream.frame', 1.5, since=since) is None, 'nothing follows stream.stop')

        user.SetWindowDisplayAffinity(wintypes.HWND(window.hwnd), 1)  # WDA_MONITOR
        time.sleep(0.2)
        got = [helper.ask('capture.window', window_id=window.hwnd), helper.ask('ocr.recognize', window_id=window.hwnd),
               helper.ask('stream.start', pid=me, window_id=window.hwnd)]
        seen = observe(helper, window, include_image=True)
        checks.expect(got == [{'error': 'capture_failed'}] * 3 and 'tree' in seen and 'image' not in seen,
                      'a window that forbids capture is never captured', f'{str(got):.300}, {list(seen)}')
        user.SetWindowDisplayAffinity(wintypes.HWND(window.hwnd), 0)
        time.sleep(0.2)
        checks.expect('image' in observe(helper, window, include_image=True), 'control.observe has a picture of another window')

        helper.ask('stream.start', pid=me, window_id=window.hwnd, video=True, max_fps=30)
        for step in ('at first', 'after a move'):
            if step == 'after a move':
                user.SetWindowPos(window.hwnd, None, 240, 220, 0, 0, 0x0015)  # not sized, raised or activated
                time.sleep(0.3)
                window.write('latin', 'Moved words')
            now = bounds(helper, window)
            frame = helper.event('stream.video', bounds=now) or {}
            units = {unit[0] & 31 for unit in base64.b64decode(frame.get('avc', '')).split(b'\0\0\1')[1:] if unit}
            checks.expect({5, 7, 8} <= units, f'stream.video gives a whole H.264 key picture {step}', f'{now}, units {units}')


def stream_ends(checks, scratch, desktop):
    """A stream of a window that closes ends."""
    with session(checks, 'stream of a closed window') as helper:
        with Window('C12 replay closing') as window:
            helper.ask('stream.start', pid=os.getpid(), window_id=window.hwnd)
        ended = helper.event('stream.ended')
        checks.expect(ended == {'window_id': window.hwnd, 'reason': 'window_gone'}, 'a stream ends with its window', ended)


def hung_app(checks, scratch, desktop):
    """An app that answers nothing holds up no read, is not taken for one without a password focus, and is read again
    once it answers."""
    with Window('C12 replay hung', controls={'edit': ('EDIT', VISIBLE, EDIT, 8, 8, 200, 24)}) as window, \
            session(checks, 'hung app') as helper:
        window.focus('edit')
        window.hang(4)
        time.sleep(0.1)
        for op, want in (('ax.overlays', None), ('ax.focused', 'ax_timeout')):
            started = time.monotonic()
            got = helper.ask(op)
            took = time.monotonic() - started
            checks.expect(got.get('error') == want and took < 0.5, f'{op} answers at once while the app in front hangs',
                          f'{took:.2f} s, {got}')
        got = observe(helper, window, include_image=True)
        checks.expect(got == {'error': 'ax_timeout'}, 'control.observe of a hung app gives nothing of it', f'{got!a:.300}')
        got = helper.ask('attention.sample', guard_focus=True)
        checks.expect(got['secure_input'] is None and got['focus_clear'] is False, 'an unread focus does not count as clear', got)
        got = soon(lambda: (helper.ask('ax.focused').get('focus') or {}).get('role'), 10)
        checks.expect(got == 'AXTextField', 'the app is read again once it answers', got)
        with other_app('slow') as slow:
            helper.ask('apps.activate', pid=os.getpid())
            window.focus('edit')
            text = helper.start('ax.window_text', pid=pid_of(slow), level='window')
            time.sleep(0.1)
            started = time.monotonic()
            got = helper.ask('attention.sample')
            took = time.monotonic() - started
            checks.expect(got['secure_input'] is False and got['focus_role'] == 'AXTextField' and text not in helper.answered
                          and took < 0.4, 'the focus is known while another app is read slowly',
                          f'{took:.2f} s, {got["secure_input"]}, {got["focus_role"]}, {helper.answered.get(text)!a:.200}')
            helper.outcome(text)


CONTROL = {'edit': ('EDIT', 'milk and eggs', EDIT, 8, 8, 220, 24), 'button': ('BUTTON', 'Press', TABSTOP, 240, 8, 80, 24),
           'check': ('BUTTON', 'Remember', TABSTOP | 3, 8, 40, 140, 24),  # BS_AUTOCHECKBOX
           'password': ('EDIT', SECRETS['password'], PASSWORD, 240, 40, 160, 24), 'free': ('STATIC', '', 0, 8, 80, 400, 200)}


def control(checks, scratch, desktop):
    """The agent sees the window, writes, presses, clicks, scrolls, drags and types where it was asked to."""
    with Window('C12 replay control', controls=CONTROL) as window, \
            session(checks, 'control', AC_HELPER_INPUT_RECORD='1') as helper:
        window.focus('edit')
        seen = observe(helper, window)
        tree = re.sub(r'\d+ ', '', seen['tree'])
        checks.expect(all(line in tree for line in ('text field, Value: milk and eggs', 'button Press', 'check box Remember, Value: 0')),
                      'control.observe shows the controls', f'{tree!a:.600}')
        write = aimed(seen, window, 'set_value', 'edit', text='bread')
        got = helper.ask('control.act', **write)
        checks.expect(got == {'effect': 'confirmed'} and window.text('edit') == 'bread', 'set_value writes the text', got)
        got = helper.ask('control.act', **dict(write, text='again'))
        checks.expect(got == {'error': 'stale_snapshot'} and window.text('edit') == 'bread', 'an action ends its snapshot', got)
        change = observe(helper, window, previous=seen['snapshot_id'])
        checks.expect(change['mode'] == 'diff' and change['tree'].count('\n') == 0 and change['tree'].endswith('Value: bread'),
                      'control.observe gives what changed', change)
        window.write('edit', 'milk and eggs')
        helper.ask('control.act', **aimed(observe(helper, window), window, 'select', 'edit', text='eggs'))
        selected = observe(helper, window)
        got = helper.ask('control.act', **aimed(selected, window, 'insert_text', 'edit', text='tea'))
        checks.expect(selected['selected_text'] == 'eggs' and got == {'effect': 'confirmed'} and window.text('edit') == 'milk and tea',
                      'insert_text replaces the text select chose', f'{selected["selected_text"]}, {got}, {window.text("edit")}')
        press = aimed(observe(helper, window), window, 'press', 'button')
        with other_app():
            helper.ask('control.act', **press)
            pressed = soon(lambda: window.clicks) and user.GetForegroundWindow() == window.hwnd
        checks.expect(pressed and window.clicks == 1, 'press brings the window to the front and presses once', window.clicks)
        helper.ask('control.act', **aimed(observe(helper, window), window, 'press', 'check'))
        seen = observe(helper, window)
        checks.expect('check box Remember, Value: 1' in seen['tree'], 'press on a check box checks it', seen['tree'])

        checks.expect(recorded(helper) == [], 'none of this needed the mouse or the keyboard')
        vx, vy, vw, vh = (user.GetSystemMetrics(n) for n in (76, 77, 78, 79))  # the virtual screen
        point, corner = centre(window.controls['free']), seen['target']['bounds']
        end = {'x': point['x'] + 40, 'y': point['y'] + 20}
        move, wheel = 0xC001, 0x0800  # MOUSEEVENTF_MOVE | ABSOLUTE | VIRTUALDESK, and WHEEL
        left, right = ([2, 4], [8, 16]) if not user.GetSystemMetrics(23) else ([8, 16], [2, 4])  # SM_SWAPBUTTON
        for action, params, want in (
                ('click', {}, [move, *left]), ('double_click', {}, [move, *left, *left]), ('right_click', {}, [move, *right]),
                ('scroll', {'delta_y': -80}, [move, wheel]),
                ('drag', {'to_x': end['x'] - corner['x'], 'to_y': end['y'] - corner['y']}, [move, left[0], *[move] * 8, left[1]])):
            before = len(recorded(helper))
            got = helper.ask('control.act', **aimed(observe(helper, window), window, action, at='free', **params))
            sent = recorded(helper)[before:]
            places = [{'x': vx + s[2] * vw // 65536, 'y': vy + s[3] * vh // 65536} for s in sent if s[1] == move]
            checks.expect(got == {'effect': 'unverifiable'} and [s[1] for s in sent] == want and places[0] == point
                          and (action != 'drag' or places[-1] == end) and (action != 'scroll' or sent[-1][4] < 0),
                          f'{action} goes to the point asked for', f'{got}, {sent}, point {point}')
        for params, want in (({'action': 'key', 'key': 'a', 'modifiers': ['ctrl', 'shift']},  # VK_CONTROL, VK_SHIFT, A
                              [(17, 0), (16, 0), (65, 0), (65, 2), (16, 2), (17, 2)]),
                             ({'action': 'insert_text', 'text': 'h\u00e9', 'on': 'button'},  # typed: it has no text to set
                              [('h', 4), ('h', 6), ('\u00e9', 4), ('\u00e9', 6)])):
            before = len(recorded(helper))
            got = helper.ask('control.act', **aimed(observe(helper, window), window, **params))
            sent = [(vk or chr(scan), flags) for _, vk, scan, flags in recorded(helper)[before:]]
            checks.expect(got == {'effect': 'unverifiable'} and sent == want, f'{params["action"]} types what was asked for', f'{got}, {sent}')


@contextlib.contextmanager
def locked_session():
    """Another desktop takes the input for the block, as the lock screen's and a UAC prompt's do."""
    user.CreateDesktopW.restype = user.OpenDesktopW.restype = ctypes.c_void_p
    user.CreateDesktopW.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    user.SwitchDesktop.argtypes = user.CloseDesktop.argtypes = [ctypes.c_void_p]
    default = user.OpenDesktopW('Default', 0, False, 0x0100)  # DESKTOP_SWITCHDESKTOP
    other = user.CreateDesktopW('C12ReplayDesk', None, None, 0, 0x10000000, None)  # GENERIC_ALL
    try:
        if not user.SwitchDesktop(other):
            raise RuntimeError('no other desktop could take the input')
        yield
    finally:
        soon(lambda: user.SwitchDesktop(default))
        user.CloseDesktop(other)
        user.CloseDesktop(default)


def refusals(checks, scratch, desktop):
    """Nothing is typed, clicked, pressed or written after a cancel, on a locked session, in another program or into a
    password field."""
    with Window('C12 replay refusals', controls=CONTROL) as window, \
            session(checks, 'refusals', AC_HELPER_INPUT_RECORD='1') as helper:
        window.focus('edit')

        def cancelled(request):
            helper.ask('cancel', target=request)
            return helper.outcome(request)

        for front in (contextlib.nullcontext(window.hwnd), other_app()):
            press = aimed(observe(helper, window), window, 'press', 'button')
            with front as hwnd:
                window.hang(0.4)  # shorter than the helper waits for an app, so that the press goes on after the cancel
                request = helper.start('control.act', **press)
                time.sleep(0.1)
                got = cancelled(request)
                time.sleep(1)
                checks.expect(got == {'error': 'cancelled'} and not window.clicks and user.GetForegroundWindow() == hwnd,
                              'a cancelled press neither presses nor brings the window to the front', f'{got}, {window.clicks}')

        for why, want in (('a cancel', 'cancelled'), ('another window in front', 'target_changed')):
            window.focus('edit')
            before = len(recorded(helper))
            with Window('C12 replay in the way', 900, 160, 240, 120) as other:
                request = helper.start('control.act', **aimed(observe(helper, window), window, 'insert_text', 'button',
                                                              text='abcdefghijklmnopqrst'))
                soon(lambda: len(helper.stderr) > before)
                if want == 'cancelled':
                    got = cancelled(request)
                else:
                    bring_front(other.hwnd)
                    got = helper.outcome(request)
                sent = len(recorded(helper))
                time.sleep(0.5)
                checks.expect(got == {'error': want} and before < sent < before + 40 and len(recorded(helper)) == sent,
                              f'typing stops at {why}', f'{got}, {sent - before} of 40')

        def refused(why, want, *acts, meanwhile=contextlib.nullcontext):
            """Each act, as the observation before meanwhile aims it, answers want and does nothing."""
            before = len(recorded(helper))
            with meanwhile():
                got = [helper.ask('control.act', **a) for a in acts]
                text = window.text('edit') if want != 'foreground_required' else None
            checks.expect(got == [{'error': want}] * len(acts) and len(recorded(helper)) == before and not window.clicks
                          and text in (None, 'milk and eggs'), f'no input {why}', f'{got}, {recorded(helper)[before:]}, {text}')
            window.focus('edit')

        window.focus('edit')
        seen = observe(helper, window)
        click, key = aimed(seen, window, 'click', at='free'), aimed(seen, window, 'key', key='return')
        write = aimed(seen, window, 'set_value', 'edit', text='written')
        refused('on a locked session', 'desktop_unavailable', click, key, write, meanwhile=locked_session)
        refused('into another program that keeps the front', 'foreground_required', click, key,
                meanwhile=lambda: other_app('locked'))

        @contextlib.contextmanager
        def covered():
            with Window('C12 replay cover', *rect(window.hwnd).values()) as cover:
                user.SetWindowPos(cover.hwnd, -1, 0, 0, 0, 0, 0x0013)  # HWND_TOPMOST
                time.sleep(0.2)
                yield cover
        refused('into a window over the point', 'occluded_target', click, meanwhile=covered)
        scroll = aimed(seen, window, 'scroll', at='free', delta_y=-120)
        with covered(), Window('C12 replay beside', 900, 500, 240, 120, {'field': ('EDIT', 'x', EDIT, 8, 8, 100, 24)}) as beside:
            beside.focus('field')
            got = helper.ask('control.act', **scroll)
            now = user.GetForegroundWindow(), user.SendMessageW(beside.hwnd, 0x8001, 0, 0)
            checks.expect(got == {'error': 'occluded_target'} and now == (beside.hwnd, beside.controls['field']),
                          'a scroll refused under a window that stays on top gives the keyboard focus back', f'{got}, {now}')
        window.focus('edit')

        @contextlib.contextmanager
        def held():
            if not user.RegisterHotKey(None, 1, 0x4007, 0x78):  # Ctrl+Alt+Shift+F9
                raise RuntimeError('the replay cannot hold Ctrl+Alt+Shift+F9')
            yield
            user.UnregisterHotKey(None, 1)
        refused('to another program\'s hot key', 'own_shortcut',
                aimed(seen, window, 'key', key='f9', modifiers=['ctrl', 'alt', 'shift']), meanwhile=held)
        refused('by a click on a password field', 'occluded_target', aimed(seen, window, 'click', at='password'))

        @contextlib.contextmanager
        def password_focused():
            window.focus('password')
            yield
        refused('into the password field with the focus', 'secure_element', key, aimed(seen, window, 'insert_text', text='typed'),
                meanwhile=password_focused)

        @contextlib.contextmanager
        def turned_password():
            edit = wintypes.HWND(window.controls['edit'])
            style = user.GetWindowLongW(edit, -16)
            user.SetWindowLongW(edit, -16, style | 0x0020)  # ES_PASSWORD
            yield
            got = helper.ask('control.read', snapshot_id=seen['snapshot_id'], element_id=write['element_id'])
            checks.expect(got == {'error': 'secure_element'}, 'a field that became a password field is not read', got)
            user.SetWindowLongW(edit, -16, style)
        refused('into a field that became a password field', 'secure_element', write, meanwhile=turned_password)

        with covered() as cover:
            cover.flyout = True
            bring_front(cover.hwnd)
            before = len(recorded(helper))
            got = helper.ask('control.act', **scroll)
            checks.expect(got == {'effect': 'unverifiable'} and len(recorded(helper)) > before,
                          'a scroll goes through once the window over the point closes', got)

    inside = {'outer': ('EDIT', 'x', PASSWORD, 8, 8, 280, 40), 'inner': ('EDIT', 'plain', EDIT, 60, 6, 200, 24, 'outer')}
    with Window('C12 replay inside a password', controls=inside) as window, \
            session(checks, 'inside a password', AC_HELPER_INPUT_RECORD='1') as helper:
        window.focus('inner')
        seen = observe(helper, window)
        got = [helper.ask('control.act', **aimed(seen, window, *act, **params))
               for act, params in ((('key',), {'key': 'a'}), (('insert_text',), {'text': 'typed'}))]
        checks.expect(got == [{'error': 'secure_element'}] * 2 and not recorded(helper) and window.text('inner') == 'plain',
                      'nothing is typed into an input inside a password field', f'{got}, {window.text("inner")}')


def dialog_buttons(checks, scratch, desktop):
    """The buttons of a message box, which the character keeps clear of."""
    title = 'C12 replay question'
    box = threading.Thread(target=user.MessageBoxW, args=(None, 'C12 replay', title, 4), daemon=True)  # MB_YESNO
    box.start()
    hwnd = soon(lambda: user.FindWindowW(None, title), 5)
    try:
        with session(checks, 'dialog buttons') as helper:
            got = helper.ask('ax.dialog_buttons', pid=os.getpid())
            want = [rect(user.GetDlgItem(wintypes.HWND(hwnd), button)) for button in (6, 7)]  # IDYES, IDNO
            checks.expect(got == {'buttons': want}, 'ax.dialog_buttons gives the box\'s Yes and No', f'{got}, {want}')
    finally:
        user.PostMessageW(hwnd, 0x0111, 7, 0)
        box.join(5)


SLEEPER = '''
import ctypes, os, pathlib, sys, time
folder, name = pathlib.Path(sys.argv[1]), sys.argv[2]
ctypes.WinDLL('kernel32').SetConsoleTitleW(name)
(folder / name).write_text(str(os.getpid()))
deadline = time.monotonic() + 60
while (folder / name).exists() and time.monotonic() < deadline:
    time.sleep(0.1)
'''


def consoles(checks, scratch, desktop):
    """The jump to a session: console.focus brings its Windows Terminal tab, behind another tab, or its console window to
    the front."""
    folder = scratch / 'consoles'
    folder.mkdir()
    (scratch / 'sleeper.py').write_text(SLEEPER, encoding='utf-8')

    def run(name):
        return [sys.executable, '-I', str(scratch / 'sleeper.py'), str(folder), name]

    names = ['C12-replay-tab', 'C12-replay-other-tab', 'C12-replay-console']
    terminal = shutil.which('wt.exe')
    if terminal:
        subprocess.Popen([terminal, '-w', 'new', 'new-tab', *run(names[0]), ';', 'new-tab', *run(names[1])])
    else:
        checks.skip('no Windows Terminal (wt.exe); only the console window is checked')
        names = names[2:]
    conhost = subprocess.Popen(['conhost.exe', *run('C12-replay-console')], creationflags=0x8)  # DETACHED_PROCESS
    try:
        soon(lambda: all((folder / name).exists() for name in names), 20)
        time.sleep(1)  # the terminal shows the titles
        with session(checks, 'consoles') as helper:
            helper.ask('workspace.watch', enabled=True)
            for name in {names[0], names[-1]}:
                with other_app():
                    got = helper.ask('console.focus', pid=int((folder / name).read_text(encoding='utf-8')))
                    time.sleep(0.5)
                    title = ctypes.create_unicode_buffer(256)
                    front = user.GetForegroundWindow()
                    user.GetWindowTextW(wintypes.HWND(front), title, 256)
                    helper.pump(lambda: False, 0.3)
                    since, place = len(helper.events), rect(front)
                    if title.value == name:
                        user.SetWindowPos(front, None, place['x'] + 9, place['y'], 0, 0, 0x0015)
                    moved = helper.event('workspace.changed', 1, since=since, reason='geometry')
                checks.expect(moved, f'a move of {name} is told')
                checks.expect(got.get('activated') is True and title.value == name, f'console.focus brings {name} to the front',
                              f'{got}, in front {title.value!a}')
    finally:
        for file in folder.iterdir():
            file.unlink()  # which ends its sleeper, and with it the tab or the window
        conhost.wait(10)


@contextlib.contextmanager
def browser(checks, helper, exe, *flags):
    """exe in a profile of its own; yields a function that opens a window with args and gives its windows.list entry. None
    when exe is not installed or has windows: no request may read a browser window the replay did not open."""
    import winreg
    path = None
    with contextlib.suppress(OSError):
        path = winreg.QueryValue(winreg.HKEY_LOCAL_MACHINE, rf'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}').strip('"')
    if not path or any(a.get('app_id') == exe and a.get('regular') for a in helper.ask('apps.running')['apps']):
        checks.skip(f'{exe} {"has windows open" if path else "is not installed"}; its windows are unchecked')
        yield None
        return
    profile = Path(tempfile.mkdtemp(prefix='c12-browser-'))
    # A new profile tests the account for an empty password (LogonUser), a failed logon that counts towards Windows'
    # account lockout, unless its state says a password this new or newer was tested.
    (profile / 'Local State').write_text(json.dumps({'password_manager': {
        'os_password_blank': False, 'os_password_last_changed': str(2 ** 62)}}), encoding='utf-8')
    started, windows = [], {}

    def new_window():
        listed = helper.ask('windows.list', include_titles=True)['windows']
        return next((w for w in listed if w.get('app_id') == exe and w.get('title') and w['window_id'] not in windows), None)

    def open_window(*args):
        started.append(subprocess.Popen([path, f'--user-data-dir={profile}', '--no-first-run', '--no-default-browser-check',
                                         *flags, *args]))
        window = soon(new_window, 30)
        windows[window['window_id']] = window
        time.sleep(3)  # its toolbar is built and the page's load over
        return window

    try:
        yield open_window
    finally:
        for hwnd in windows:
            user.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
        try:
            started[0].wait(15)
        except subprocess.TimeoutExpired:
            subprocess.run(['taskkill', '/PID', str(started[0].pid), '/T', '/F'], capture_output=True, timeout=30)
        time.sleep(1)
        shutil.rmtree(profile, ignore_errors=True)


def browsers(checks, scratch, desktop):
    """Of the browser window in front the host is read, and nothing of a private one; a video in front is noticed."""
    english = kernel.GetUserDefaultUILanguage() & 0x3FF == 0x09
    with Window('C12 replay browsers', 0, 0, 200, 100) as window, session(checks, 'browsers') as helper:
        def front_tab(exe, opened):
            """browser.front_tab once opened has the front, handed on by the replay's window."""
            if user.GetForegroundWindow() != opened['window_id'] and not (bring_front(window.hwnd) and bring_front(opened['window_id'])):
                raise RuntimeError(f'the {exe} window did not come to the front')
            return helper.ask('browser.front_tab', app_id=exe)

        address = 'http://c12-replay.invalid/tab?q=1'  # never resolves (RFC 6761)
        # Chrome adds to an error page's name, which leaves a plain window's state unknown.
        for exe, private, plain_page, host in (('msedge.exe', '--inprivate', address, 'c12-replay.invalid'),
                                               ('chrome.exe', '--incognito', 'about:blank', None)):
            with browser(checks, helper, exe) as open_window:
                if not open_window:
                    continue
                plain = open_window('--new-window', plain_page)
                got = front_tab(exe, plain)
                checks.expect(got == {'url_host': host, 'incognito': False, 'window_id': plain['window_id']},
                              f'browser.front_tab reads the host of a plain {exe} window', got)
                hidden = open_window(private, address)
                got = front_tab(exe, hidden)
                # Chrome translates its mark: of a language the helper does not know the state is null, never false.
                state = got.get('incognito') is True or exe == 'chrome.exe' and not english and got.get('incognito') is None
                checks.expect(state and got['url_host'] is None and got['window_id'] in (hidden['window_id'], None),
                              f'browser.front_tab gives no host of a private {exe} window', got)

        page = scratch / 'form.html'
        page.write_text(f'''<!doctype html><title>C12 replay form</title><body id="all"><p id="beside">{VISIBLE}</p>
            <form><div><input type="password" value="{SECRETS['password']}"></div></form><p>below</p>
            <script>getSelection().selectAllChildren(document.getElementById(location.hash.slice(1)))</script>''', encoding='utf-8')
        with browser(checks, helper, 'msedge.exe') as open_window:
            for part, want in (('beside', {'text': VISIBLE}), ('all', {'text': None, 'refused': True})) if open_window else ():
                opened = open_window('--new-window', page.as_uri() + '#' + part)
                front_tab('msedge.exe', opened)
                # Chromium builds its tree once a client reads it.
                soon(lambda: helper.ask('ax.selected_text', pid=opened['pid']) != {'text': None})
                got = helper.ask('ax.selected_text', pid=opened['pid'])
                checks.expect(got == want, f'on a page with a password box, a selection {part} gives {want}', got)

        page = scratch / 'video.html'
        silence(scratch / 'video.wav', 30)
        page.write_text('<!doctype html><title>C12 replay video</title><body style="margin:0">'
                        '<video src="video.wav" autoplay loop style="width:100vw;height:100vh"></video>', encoding='utf-8')
        with browser(checks, helper, 'msedge.exe', '--start-fullscreen', '--autoplay-policy=no-user-gesture-required') as open_window:
            if open_window:
                video = open_window('--new-window', page.as_uri())
                front_tab('msedge.exe', video)
                got = soon(lambda: (s := helper.ask('attention.sample'))['screen_mode'] == 'fullscreen'
                           and video['pid'] in (s['video_pids'] or []), 5)
                checks.expect(got, 'attention.sample notices the fullscreen window and the video that plays')


ALWAYS = (protocol, crash, control_pipe, microphone, models, fixtures)
DESKTOP = (secrets, keys, windows, pictures, stream_ends, hung_app, control, refusals, dialog_buttons, consoles, browsers)


def main(scenarios=None):
    checks = Checks()
    os.environ['AC_HELPER_MODELS_DIR'] = str(MODELS)
    # Coordinates in physical pixels, as the helper's.
    user.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # PER_MONITOR_AWARE_V2
    desktop = bool(user.IsWindowVisible(user.GetDesktopWindow()))  # false in session 0
    if not desktop:
        checks.skip('no visible desktop: ' + ', '.join(s.__name__ for s in DESKTOP))
    with session(checks, 'model') as helper:
        got = helper.ask('speech.fetch', session='model', locale='zh-CN')
        checks.expect(got == {'session': 'model'}, 'MODELS holds the speech model', got)
    Window.base = Window('C12 replay', 0, 0, 200, 80).hwnd
    for scenario in scenarios or (DESKTOP if desktop else ()) + ALWAYS:
        started = time.monotonic()
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as scratch:
            try:
                scenario(checks, Path(scratch), desktop)
            except Exception:
                checks.expect(False, f'{scenario.__name__} runs to its end', traceback.format_exc())
        print(f'note: {scenario.__name__} took {time.monotonic() - started:.1f} s', flush=True)
    print(f'HELPER-WIN: {checks.total} checks, {checks.skipped} skipped, {checks.failed} failed')
    return 1 if checks.failed else 0


if __name__ == '__main__':
    sys.exit(other_app_main(sys.argv[1]) if sys.argv[1:] else main())
