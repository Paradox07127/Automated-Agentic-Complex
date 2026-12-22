#!/usr/bin/env python3
"""End-to-end run of a packaged Mac app: a real model reply, real speech, the real renderer on screen and every page.

Usage (opens real windows, so under the gpu lock and in the background):
  tools/platform/gpu-lock.sh e2e python3 -I tools/qa/packaged_e2e.py --app <Agentic Complex.app> --out <dir>

Not in the gate: it starts the real app with its renderer window on the desktop (GPU and a visible window), plays speech
on the speakers, and spends real model calls (Claude Code CLI, haiku) on the user's login, so it cannot run unattended or
in parallel with the gate's suites.

Isolation: a temporary support dir (config.json, agentd state, the Chromium profile, logs) and a library of copied
packages; the installed app's data is only read, and of it only `agentd/character-runtime.json` (kernel, model, effort;
no credential file) is copied, with model haiku and effort low, and its voice base is cloned (APFS, `cp -c -R`) into the
support dir, where the run's agentd looks for it (infra/paths.py local_support_dir); the run records whether the installed
voice base's manifests changed (`voice_base_changed`, empty when isolated). agentd listens on --port (default 48815), Chromium's
DevTools on --cdp-port (default 48816); both must be free, and the installed app's 48800 is refused. The pages are driven
through `window.agenticComplex` over the DevTools protocol.

Steps: cold start (agentd running with the app's voice.breeze server, which speaks nothing here as no model ships; renderer
hello); the library's default character says two lines; switch to the next and say one; hide the character, say one, show it again; open every page
route at 800x600 and 1280x800 with a screenshot each, collecting console errors and uncaught exceptions; watch the shell
and renderer logs for renderer exits throughout; quit through the bridge.
Speech and model times come from the run's agentd.sqlite trace_events, input.received being 0.

Writes <out>/result.json, <out>/README.md (a Chinese table), <out>/shots/*.png and <out>/logs/ (the run's logs and
agentd.sqlite). Exits 0 when every step passed, else 1.
"""
import argparse
import base64
import datetime
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time

REPO = Path(__file__).resolve().parents[2]
INSTALLED_STATE = Path.home() / 'Library/Application Support/AgenticComplex/agentd'
# The installed app's voice base: read only, cloned into the run's support dir.
VOICE_BASE = INSTALLED_STATE.parent / 'voice-base'
FORBIDDEN_PORT = 48800
ELECTRON_ARGUMENTS = ['--no-push-to-talk', '--no-attention']
ROUTES = ('/home', '/overview', '/chat', '/memory', '/character', '/features', '/settings', '/tasks', '/onboarding', '/diag')
# Pages the shipped app opens only in 开发者模式 (devMode.ts, off by default there).
DEV_ROUTES = ('/diag',)
SIZES = ((800, 600), (1280, 800))
LINES = {
    'first_1': '你好，用一句话介绍一下你自己。',
    'first_2': '今天过得怎么样？一句话回答就好。',
    'second_1': '你好，你是谁？一句话回答。',
    'hidden_1': '我把你先藏起来一会儿，你还在吗？一句话回答。',
}
# Renderer trouble in avatar.log's text lines (its JSON stats lines carry counters named like these).
AVATAR_TROUBLE = re.compile(r'nonfinite|crash|fatal|panic|abort|traceback|\berror:', re.I)


class Failure(Exception):
    pass


def port_listening(port):
    run = subprocess.run(['lsof', '-nP', '-iTCP:%d' % port, '-sTCP:LISTEN'], capture_output=True, text=True)
    return run.stdout.strip()


def avatar_log_time(line):
    """Epoch seconds of an avatar.log line's leading local timestamp (NSLog's), else None."""
    m = re.match(r'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) ', line)
    return datetime.datetime.strptime(m.group(1), '%Y-%m-%d %H:%M:%S.%f').timestamp() if m else None


def log_time(line):
    """Epoch seconds of a shell log line's leading timestamp, else None."""
    m = re.match(r'(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d) ', line)
    return datetime.datetime.fromisoformat(m.group(1)).timestamp() if m else None


# --- DevTools protocol over a minimal RFC 6455 client --------------------------------------------------------------------

class CDP:
    """One DevTools target: commands block until their reply; events are kept in `events` as they arrive."""

    def __init__(self, ws_url, timeout=30):
        m = re.match(r'ws://([^/:]+):(\d+)(/.*)', ws_url)
        self.sock = socket.create_connection((m.group(1), int(m.group(2))), timeout=timeout)
        key = base64.b64encode(secrets.token_bytes(16)).decode()
        self.sock.sendall(('GET %s HTTP/1.1\r\nHost: %s:%s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                           'Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n'
                           % (m.group(3), m.group(1), m.group(2), key)).encode())
        head = b''
        while b'\r\n\r\n' not in head:
            chunk = self.sock.recv(1)
            if not chunk: raise Failure('DevTools handshake closed')
            head += chunk
        if b' 101 ' not in head.split(b'\r\n')[0]: raise Failure('DevTools handshake: ' + head.split(b'\r\n')[0].decode())
        self.sock.settimeout(None)
        self.next_id, self.replies, self.events, self.closed = 0, {}, [], False
        self.lock, self.cond = threading.Lock(), threading.Condition()
        self.listeners = []
        threading.Thread(target=self._read, daemon=True).start()

    def _exact(self, n):
        data = b''
        while len(data) < n:
            chunk = self.sock.recv(n - len(data))
            if not chunk: raise EOFError
            data += chunk
        return data

    def _frame(self):
        b0, b1 = self._exact(2)
        n = b1 & 0x7f
        if n == 126: n = struct.unpack('>H', self._exact(2))[0]
        elif n == 127: n = struct.unpack('>Q', self._exact(8))[0]
        mask = self._exact(4) if b1 & 0x80 else None
        data = self._exact(n)
        if mask: data = bytes(c ^ mask[i % 4] for i, c in enumerate(data))
        return b0 & 0x80, b0 & 0x0f, data

    def _send_frame(self, opcode, data):
        mask = secrets.token_bytes(4)
        n = len(data)
        head = bytes([0x80 | opcode])
        if n < 126: head += bytes([0x80 | n])
        elif n < 65536: head += bytes([0x80 | 126]) + struct.pack('>H', n)
        else: head += bytes([0x80 | 127]) + struct.pack('>Q', n)
        with self.lock:
            self.sock.sendall(head + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(data)))

    def _read(self):
        try:
            message = b''
            while True:
                fin, opcode, data = self._frame()
                if opcode == 9: self._send_frame(10, data); continue
                if opcode == 8: break
                if opcode in (0, 1, 2): message += data
                if not fin or opcode not in (0, 1, 2): continue
                d, message = json.loads(message), b''
                with self.cond:
                    if 'id' in d: self.replies[d['id']] = d
                    else:
                        self.events.append(d)
                        for listener in self.listeners: listener(d)
                    self.cond.notify_all()
        except (OSError, EOFError, ValueError):
            pass
        with self.cond:
            self.closed = True
            self.cond.notify_all()

    def send(self, method, params=None, timeout=60):
        with self.cond:
            self.next_id += 1
            i = self.next_id
        self._send_frame(1, json.dumps(dict(id=i, method=method, params=params or {})).encode())
        deadline = time.monotonic() + timeout
        with self.cond:
            while i not in self.replies:
                if self.closed: raise Failure('DevTools connection closed during ' + method)
                left = deadline - time.monotonic()
                if left <= 0: raise Failure('DevTools %s: no reply within %d s' % (method, timeout))
                self.cond.wait(left)
            reply = self.replies.pop(i)
        if 'error' in reply: raise Failure('DevTools %s: %s' % (method, reply['error'].get('message')))
        return reply['result']

    def evaluate(self, expression, timeout=60):
        """The JSON value of `expression` (awaited) in the page; raises Failure with the page's exception text."""
        r = self.send('Runtime.evaluate', dict(expression=expression, awaitPromise=True, returnByValue=True,
                                               timeout=timeout * 1000), timeout + 5)
        if 'exceptionDetails' in r:
            d = r['exceptionDetails']
            raise Failure('page: ' + ((d.get('exception') or {}).get('description') or d.get('text') or 'exception'))
        return r['result'].get('value')

    def close(self):
        try:
            self._send_frame(8, b'')
            self.sock.close()
        except OSError:
            pass


def cdp_targets(port):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        connection.request('GET', '/json/list')
        return json.loads(connection.getresponse().read())
    except (OSError, ValueError):
        return None
    finally:
        connection.close()


# --- the run's files ------------------------------------------------------------------------------------------------------

def components(app):
    resources = app / 'Contents/Resources'
    lock = json.loads((resources / 'composition.lock.json').read_text(encoding='utf-8'))
    out = {}
    for ref in [lock['host'], *lock['components']]:
        directory = resources / 'components' / ref['id']
        out[ref['id']] = (directory / 'payload', json.loads((directory / 'component.json').read_text(encoding='utf-8')).get('entrypoints', {}))
    return out


def main_checkout():
    """The main checkout, also from a worktree: the parent of git's common dir."""
    run = subprocess.run(['git', '-C', str(REPO), 'rev-parse', '--path-format=absolute', '--git-common-dir'], capture_output=True, text=True)
    return Path(run.stdout.strip()).parent if run.returncode == 0 else REPO


def library_characters(source_library):
    """The run's characters from source_library's current.json: its default character, then the next two in library order."""
    doc = json.loads((source_library / 'current.json').read_text(encoding='utf-8'))
    default, ids = doc.get('default_character'), [row['id'] for row in doc['characters']]
    if default not in ids: raise Failure('default character %s is not in %s' % (default, source_library / 'current.json'))
    characters = (default, *[cid for cid in ids if cid != default][:2])
    if len(characters) < 2: raise Failure('%s holds no character to switch to' % (source_library / 'current.json'))
    return characters


def build_library(source_library, python, agentd, library, characters):
    """A new library at library holding the package files of characters from source_library (read only), the first the
    default, composed with the app's own library code."""
    rows = {row['id']: row['package'] for row in json.loads((source_library / 'current.json').read_text(encoding='utf-8'))['characters']}
    packages = []
    for cid in characters:
        packages += ['--package', str(source_library / rows[cid])]
    run = subprocess.run([str(python), '-I', str(Path(agentd) / 'character_tool.py'), 'compose', *packages, '--default', characters[0],
                          '--output', str(library)], capture_output=True, text=True)
    if run.returncode: raise Failure('library compose failed: ' + (run.stderr.strip().splitlines() or ['exit %d' % run.returncode])[-1])
    return library / 'current.json'


def kernel_settings(state):
    """The installed app's kernel, model and effort (read only), as haiku at effort low, into the run's state dir."""
    source = INSTALLED_STATE / 'character-runtime.json'
    settings = json.loads(source.read_text(encoding='utf-8'))
    settings.update(model='haiku', effort='low')
    state.mkdir(parents=True, exist_ok=True)
    (state / 'character-runtime.json').write_text(json.dumps(settings) + '\n', encoding='utf-8')
    return {k: settings.get(k) for k in ('backend', 'runtime_source', 'auth_source', 'model', 'effort', 'max_budget_usd')}


def build_config(app, support, port, catalog, character):
    parts = components(app)
    python = parts['runtime.python'][0] / parts['runtime.python'][1]['python']
    agentd = parts['agentd'][0] / 'agentd'
    config = dict(
        avatar_app=str(app), avatar_executable=str(app / 'Contents/MacOS/AgenticComplexMetalAvatar'),
        agentd_dir=str(agentd), python=str(python),
        agentd_launcher=str(parts['agentd'][0] / parts['agentd'][1]['launcher']),
        harness_sites={cid: str(parts[cid][0]) for cid in ('harness.pi',) if cid in parts},
        character_catalog=str(catalog), character=character, agentd_port=port,
        support_dir=str(support), agentd_state_dir=str(support / 'agentd'),
        characters=[], voice_hotkey='', hotkey_quick_input='', hotkey_look='',
        hotkey_toggle_avatar='', hotkey_click_through='', hotkey_radial_menu='', hotkey_selection='',
        plugins=dict(harness_bridge=True, screen_awareness=False, computer_use=False), sense_input_counts=False,
        share_page_text=False, share_window_text=False, share_typed_text=False, share_screenshots=False,
        proactive_speech=False, mute=False, voice_provider='gsv_cpp', onboarding_done=True,
        system_notifications=False,
        # routes() knows an error page by its zh-Hans text.
        ui_language='zh-Hans')
    if 'voice.gsv' in parts:
        payload, entry = parts['voice.gsv']
        config.update(gsv_server=str(payload / entry['server']), gsv_sidecar_script=str(payload / entry['sidecar']))
    if 'voice.breeze' in parts:
        payload, entry = parts['voice.breeze']
        config.update(breeze_server=str(payload / entry['server']))
    return config, python, agentd


def agentd_command_line(state_dir):
    """The command line of the agentd running with state_dir as ps shows it (the launcher runs agentd in its own process), else None."""
    run = subprocess.run(['ps', '-ww', '-ax', '-o', 'args='], capture_output=True, text=True)
    return next((line for line in run.stdout.splitlines() if '--state-dir %s ' % state_dir in line), None)


# --- the run --------------------------------------------------------------------------------------------------------------

class Run:
    def __init__(self, args):
        self.args = args
        self.app = Path(os.path.realpath(args.app))
        self.out = Path(args.out).resolve()
        self.result = dict(schema='endfield-packaged-e2e/v1', app=str(self.app), port=args.port, cdp_port=args.cdp_port,
                           started_at=None, steps=[], turns=[], routes=[], console=[], renderer=dict(), usage=None,
                           ok=False, error=None)
        self.t0 = None
        self.config = None
        self.proc = None
        self.page = None
        self.step_name = 'setup'
        self.marks = {}

    # helpers
    def now(self):
        return round(time.time() - self.t0, 3)

    def step(self, name, ok, error=None, **details):
        row = dict(name=name, ok=ok, at_s=self.now() if self.t0 else None, error=error, **details)
        self.result['steps'].append(row)
        print('STEP %-22s %s%s' % (name, 'ok' if ok else 'FAIL', '' if error is None else ' ' + str(error)), flush=True)
        return row

    def log_lines(self, name='companion.log'):
        path = self.support / 'logs' / name
        return path.read_text(errors='replace', encoding='utf-8').splitlines() if path.is_file() else []

    def wait_log(self, pattern, seconds, after=0.0):
        """(epoch, match) of the first companion.log line matching `pattern` at or after epoch `after`, within seconds."""
        deadline = time.monotonic() + seconds
        while True:
            for line in self.log_lines():
                at = log_time(line)
                m = re.search(pattern, line)
                if m and at is not None and at >= after: return at, m
            if time.monotonic() >= deadline or (self.proc and self.proc.poll() is not None): return None, None
            time.sleep(0.25)

    def db(self):
        path = self.support / 'agentd/agentd.sqlite'
        if not path.is_file(): return None
        return sqlite3.connect('%s?mode=ro' % path.as_uri(), uri=True, timeout=5)

    def last_trace_row(self):
        db = self.db()
        if db is None: return 0
        try: return db.execute('SELECT COALESCE(MAX(id), 0) FROM trace_events').fetchone()[0]
        except sqlite3.Error as e: raise Failure('agentd.sqlite trace read: %s' % e)
        finally: db.close()

    # setup
    @staticmethod
    def voice_manifests():
        """{path: bytes} of the voice base's registered voice manifests, read only."""
        return {str(m): m.read_bytes() for m in VOICE_BASE.glob('*/voices/*/manifest.json') if m.is_file()}

    def voice_base_report(self):
        """The installed voice base's manifests the run changed, none when its agentd registered its voices in its own
        clone; a changed AR into this run's library is lost with the run unless --keep."""
        changed, now = [], self.voice_manifests()
        for path in sorted(set(self.voices_before) | set(now)):
            data = now.get(path)
            if self.voices_before.get(path) == data: continue
            try: ar = json.loads(data).get('ar') if data is not None else None
            except ValueError: ar = None
            changed.append(dict(manifest=path, ar=ar, into_run=bool(ar) and str(ar).startswith(str(self.work)), removed=data is None))
        self.result['voice_base_changed'] = changed
        if changed:
            self.step('voice_base', False, 'the run changed the installed voice base: ' + ', '.join(c['manifest'] for c in changed))

    def prepare(self):
        args = self.args
        self.out.mkdir(parents=True, exist_ok=True)
        (self.out / 'shots').mkdir(exist_ok=True)
        self.voices_before = self.voice_manifests()
        for port in (args.port, args.cdp_port):
            if port == FORBIDDEN_PORT: raise Failure('port %d is the installed app\'s' % FORBIDDEN_PORT)
            busy = port_listening(port)
            if busy: raise Failure('port %d is in use:\n%s' % (port, busy))
        if not (self.app / 'Contents/Info.plist').is_file(): raise Failure('not an app bundle: %s' % self.app)
        self.work = Path(os.path.realpath(tempfile.mkdtemp(prefix='ace2e-')))
        self.support = self.work / 'support'
        self.support.mkdir()
        if VOICE_BASE.is_dir():
            subprocess.run(['cp', '-c', '-R', str(VOICE_BASE), str(self.support / 'voice-base')], check=True)
        self.result['support_dir'] = str(self.support)
        self.result['kernel'] = kernel_settings(self.support / 'agentd')
        catalog = self.support / 'characters/current.json'
        self.characters = library_characters(args.library)
        self.settings, python, agentd = build_config(self.app, self.support, args.port, catalog, self.characters[0])
        build_library(args.library, python, agentd, catalog.parent, self.characters)
        self.config = self.support / 'config.json'
        self.config.write_text(json.dumps(self.settings, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')

    def launch(self):
        executable = self.app / 'Contents/MacOS' / plistlib.loads((self.app / 'Contents/Info.plist').read_bytes())['CFBundleExecutable']
        env = {k: v for k, v in os.environ.items() if k != 'ELECTRON_RUN_AS_NODE'}
        self.t0 = time.time()
        self.result['started_at'] = datetime.datetime.fromtimestamp(self.t0).astimezone().isoformat(timespec='seconds')
        with open(self.out / 'launch.log', 'ab') as out:
            self.proc = subprocess.Popen([str(executable), '--config', str(self.config), '--quit-after', str(self.args.quit_after),
                                          '--remote-debugging-port=%d' % self.args.cdp_port, *ELECTRON_ARGUMENTS],
                                         env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT)

    def cold_start(self):
        at, m = self.wait_log(r'STARTED pid=(\d+)', 60)
        if not m: raise Failure('companion.log has no STARTED line within 60 s')
        self.marks['started'] = at
        at, m = self.wait_log(r'STATUS agentd=(running|failed\S*)', 120)
        agentd_ok = bool(m) and m.group(1) == 'running'
        self.step('cold_start.agentd_running', agentd_ok, None if agentd_ok else (m.group(0) if m else 'no STATUS agentd=running within 120 s'),
                  t_s=round(at - self.t0, 3) if at else None)
        if not agentd_ok: raise Failure('agentd did not start')
        self.breeze_server()
        at, m = self.wait_log(r'HOSTLINK hello character=(\S*)', 180)
        self.step('cold_start.renderer_hello', bool(m), None if m else 'no HOSTLINK hello within 180 s',
                  t_s=round(at - self.t0, 3) if at else None, character=m.group(1) if m else None)
        presented = self.first_presented(0.0, 30)
        self.step('cold_start.renderer_first_frame', presented is not None, None if presented else 'avatar.log has no first_presented within 30 s',
                  t_s=round(presented - self.t0, 3) if presented else None)

    def breeze_server(self):
        """The app's voice.breeze resolves to its server and agentd runs with --breeze-server naming it."""
        server = self.settings.get('breeze_server')
        line = agentd_command_line(self.support / 'agentd')
        error = ('the app has no voice.breeze' if server is None else 'voice.breeze has no %s' % server if not Path(server).is_file()
                 else 'no agentd process with --state-dir %s' % (self.support / 'agentd') if line is None
                 else None if '--breeze-server %s' % server in line else 'agentd runs without --breeze-server %s' % server)
        self.step('cold_start.breeze_server', error is None, error, server=server)

    def first_presented(self, after, seconds):
        """Epoch of the renderer's first presented frame after `after` (avatar.log), else None."""
        deadline = time.monotonic() + seconds
        while True:
            for line in self.log_lines('avatar.log'):
                at = avatar_log_time(line)
                if 'AAC_HOSTLINK first_presented' in line and at is not None and at >= after: return at
            if time.monotonic() >= deadline: return None
            time.sleep(0.25)

    def attach(self):
        """The main window's page, opened through a page's bridge or a second launch."""
        deadline = time.monotonic() + 60
        targets = None
        while time.monotonic() < deadline:
            targets = cdp_targets(self.args.cdp_port)
            if targets is not None: break
            time.sleep(0.5)
        if targets is None: raise Failure('DevTools port %d did not answer' % self.args.cdp_port)
        self.result['targets_at_start'] = [dict(type=t.get('type'), url=t.get('url'), title=t.get('title')) for t in targets]
        main = self.main_target(targets)
        if main is None:
            opened = False
            for t in targets:
                if t.get('type') != 'page' or not t.get('webSocketDebuggerUrl'): continue
                try:
                    c = CDP(t['webSocketDebuggerUrl'])
                    opened = c.evaluate("(() => { const b = window.agenticComplex; if (!b || !b.window || !b.window.openMain) return false;"
                                        " b.window.openMain('/home'); return true; })()", 10)
                    c.close()
                except Failure:
                    opened = False
                if opened: break
            if not opened:
                executable = self.app / 'Contents/MacOS' / plistlib.loads((self.app / 'Contents/Info.plist').read_bytes())['CFBundleExecutable']
                subprocess.run([str(executable), '--config', str(self.config), *ELECTRON_ARGUMENTS], timeout=60,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            deadline = time.monotonic() + 30
            while main is None and time.monotonic() < deadline:
                time.sleep(0.5)
                main = self.main_target(cdp_targets(self.args.cdp_port) or [])
        if main is None: raise Failure('no main window page among the DevTools targets')
        self.page = CDP(main['webSocketDebuggerUrl'])
        self.page.listeners.append(self.on_event)
        for domain in ('Runtime.enable', 'Log.enable', 'Page.enable'): self.page.send(domain)
        deadline = time.monotonic() + 30
        while not self.page.evaluate("document.readyState === 'complete' && !!window.agenticComplex"):
            if time.monotonic() > deadline: raise Failure('main page did not load its bridge')
            time.sleep(0.3)
        surface = self.page.evaluate('window.agenticComplex.surface')
        self.step('main_window', surface == 'main', None if surface == 'main' else 'surface %r' % surface, url=main.get('url'))

    @staticmethod
    def main_target(targets):
        pages = [t for t in targets if t.get('type') == 'page' and t.get('webSocketDebuggerUrl')]
        return next((t for t in pages if re.search(r'/main\.html', t.get('url', ''))), None)

    def on_event(self, d):
        method, p = d.get('method'), d.get('params', {})
        entry = None
        if method == 'Runtime.consoleAPICalled' and p.get('type') in ('error', 'assert'):
            entry = dict(kind='console.' + p['type'], text=' '.join(str(a.get('value', a.get('description', ''))) for a in p.get('args', [])))
        elif method == 'Runtime.exceptionThrown':
            d2 = p.get('exceptionDetails', {})
            entry = dict(kind='exception', text=(d2.get('exception') or {}).get('description') or d2.get('text'))
        elif method == 'Log.entryAdded' and p.get('entry', {}).get('level') == 'error':
            e = p['entry']
            entry = dict(kind='log.' + e.get('source', ''), text=e.get('text'), url=e.get('url'))
        if entry is not None:
            entry.update(step=self.step_name, at_s=self.now())
            self.result['console'].append(entry)

    def bridge(self, call, timeout=60):
        return self.page.evaluate('(async () => { const b = window.agenticComplex; return %s; })()' % call, timeout)

    # turns
    def say(self, label, character, wait_s=150, playback=True):
        """One /say; `playback` false while the character is hidden: her renderer, which plays speech, is closed then."""
        self.step_name = 'say.' + label
        text = LINES[label]
        before = self.last_trace_row()
        sent = time.time()
        try:
            reply = self.bridge("await b.agentd.request('POST', '/say', %s)" % json.dumps(dict(text=text, source='text'), ensure_ascii=False))
        except Failure as e:
            reply = dict(status=0, error=dict(code='exception', detail=str(e)))
        turn = dict(label=label, character=character, text=text, sent_at_s=round(sent - self.t0, 3), say_status=reply.get('status'),
                    say_error=reply.get('error'))
        if reply.get('status') != 202:
            turn.update(ok=False, error='/say answered %s %s' % (reply.get('status'), json.dumps(reply.get('error') or reply.get('body'), ensure_ascii=False)))
            self.result['turns'].append(turn)
            self.step('say.' + label, False, turn['error'])
            return turn
        deadline = time.monotonic() + wait_s
        events = []
        self.trace_error = None
        while time.monotonic() < deadline:
            events = self.turn_events(before)
            if self.turn_done(events, playback): break
            time.sleep(0.5)
        turn.update(self.turn_marks(events))
        needed = ('first_token_s', 'first_audio_s', 'playback_s', 'playback_end_s') if playback else ('first_token_s', 'first_audio_s')
        ended = not playback or turn.get('playback_end') == dict(kind='playback.ended', status='ok')
        turn['ok'] = all(turn.get(k) is not None for k in needed) and turn.get('settled') == 'completed' and ended
        if not turn['ok']:
            missing = [k for k in needed if turn.get(k) is None]
            turn['error'] = 'settled=%s, missing %s%s%s' % (turn.get('settled'), ', '.join(missing) or '-',
                                                            '' if ended else ', playback end ' + json.dumps(turn.get('playback_end')),
                                                            '' if turn.get('failures') is None else ', failures ' + json.dumps(turn['failures'], ensure_ascii=False))
            if self.trace_error: turn['error'] += ', trace read: ' + self.trace_error
        self.result['turns'].append(turn)
        self.step('say.' + label, turn['ok'], turn.get('error'), first_token_s=turn.get('first_token_s'),
                  first_audio_s=turn.get('first_audio_s'), playback_s=turn.get('playback_s'))
        return turn

    def turn_events(self, after_row):
        db = self.db()
        if db is None: return []
        try:
            row = db.execute("SELECT trace_id FROM trace_events WHERE id > ? AND kind = 'input.received'"
                             " AND json_extract(event, '$.attrs.source') = 'text' ORDER BY id LIMIT 1", (after_row,)).fetchone()
            if row is None: return []
            return [dict(json.loads(e), _text=t) for e, t in
                    db.execute('SELECT event, text FROM trace_events WHERE trace_id = ? ORDER BY id', (row[0],))]
        except sqlite3.Error as e:
            self.trace_error = str(e)
            return []
        finally:
            db.close()

    @staticmethod
    def turn_done(events, playback):
        kinds = [e['kind'] for e in events]
        if 'turn.settled' not in kinds: return False
        if 'speech.requested' not in kinds or 'speech.failed' in kinds: return True
        if any(k in ('playback.ended', 'playback.interrupted') for k in kinds): return True
        speech = lambda kind: {e['attrs'].get('speech_id') for e in events if e['kind'] == kind}  # noqa: E731
        finished = [e for e in events if e['kind'] == 'speech.finished']
        # Every clause synthesized: done when nothing is to be played, or when every synthesis failed.
        return speech('speech.requested') <= speech('speech.finished') and (
            not playback or all(e.get('status') == 'failed' for e in finished))

    @staticmethod
    def _gap(a, b):
        """Seconds from event a to b: agentd's monotonic clock when both are on it, else the wall."""
        local = ('agentd', 'tts')
        if a['producer'] in local and b['producer'] in local and a.get('producer_epoch') == b.get('producer_epoch') \
                and 't_mono_ms' in a and 't_mono_ms' in b:
            return round((b['t_mono_ms'] - a['t_mono_ms']) / 1000, 3)
        wall = lambda e: datetime.datetime.fromisoformat(e['t_wall']).timestamp()  # noqa: E731
        return round(wall(b) - wall(a), 3)

    def turn_marks(self, events):
        first = lambda test: next((e for e in events if test(e)), None)  # noqa: E731
        received = first(lambda e: e['kind'] == 'input.received')
        if received is None: return dict(settled=None, events=0)
        started = first(lambda e: e['kind'] == 'model.started' and e['attrs'].get('call') == 'character_agent')
        token = started and first(lambda e: e['kind'] == 'model.first_token' and e.get('span_id') == started.get('span_id'))
        finished = started and first(lambda e: e['kind'] == 'model.finished' and e.get('span_id') == started.get('span_id'))
        audio = first(lambda e: e['kind'] == 'speech.first_audio')
        played = first(lambda e: e['kind'] == 'playback.started')
        ended = first(lambda e: e['kind'] in ('playback.ended', 'playback.interrupted'))
        settled = first(lambda e: e['kind'] == 'turn.settled')
        line = first(lambda e: e['kind'] == 'line.parsed')
        rel = lambda e: None if e is None else self._gap(received, e)  # noqa: E731
        failures = [dict(kind=e['kind'], status=e.get('status'), attrs={k: v for k, v in e['attrs'].items() if k not in ('text',)})
                    for e in events if e.get('status') not in (None, 'ok') or e['kind'] == 'speech.failed']
        reply = None
        if line is not None:
            reply = (line.get('_text') and json.loads(line['_text']).get('text')) or line['attrs'].get('text')
            if isinstance(reply, dict): reply = None
        return dict(trace_id=received['trace_id'], model_started_s=rel(started), first_token_s=rel(token), model_finished_s=rel(finished),
                    first_audio_s=rel(audio), playback_s=rel(played), playback_end_s=rel(ended),
                    playback_end=ended and dict(kind=ended['kind'], status=ended.get('status')), settled_s=rel(settled),
                    settled=settled['attrs'].get('state') if settled else None, reply=reply,
                    model=finished['attrs'].get('model') if finished else None, failures=failures or None, events=len(events))

    # character, visibility
    def switch(self, cid):
        self.step_name = 'switch.' + cid
        began = time.time()
        try:
            result = self.bridge("await b.character.switchTo(%s)" % json.dumps(cid), 90)
        except Failure as e:
            result = dict(ok=False, reason='exception', detail=str(e))
        took = round(time.time() - began, 3)
        at, m = self.wait_log(r'HOSTLINK character_changed id=%s ms=(\d+)' % re.escape(cid), 60, after=began)
        ok = bool(result and result.get('ok')) and bool(m)
        error = None if ok else (json.dumps(result, ensure_ascii=False) if not (result and result.get('ok')) else
                                 'no HOSTLINK character_changed id=%s within 60 s' % cid)
        self.step('switch.' + cid, ok, error, duration_s=took, result=result, renderer_ms=int(m.group(1)) if m else None,
                  avatar_state=self.avatar_state())

    def avatar_state(self):
        try: return self.bridge('await b.avatar.state()', 15)
        except Failure as e: return dict(error=str(e))

    def processes_state(self):
        try: return self.bridge('await b.supervisor.state()', 15)
        except Failure as e: return dict(error=str(e))

    def hide_say_show(self):
        self.step_name = 'hide'
        try:
            self.bridge('await b.avatar.setVisible(false)', 30)
            error = None
        except Failure as e:
            error = str(e)
        time.sleep(3)
        state = self.avatar_state()
        avatar = (self.processes_state().get('avatar') or {})
        self.step('hide', error is None and state.get('visible') is False, error, avatar_state=state, avatar_process=avatar.get('state'))
        self.say('hidden_1', self.characters[1], playback=False)
        self.step_name = 'show'
        began = time.time()
        try:
            self.bridge('await b.avatar.setVisible(true)', 30)
            error = None
        except Failure as e:
            error = str(e)
        at, m = self.wait_log(r'HOSTLINK hello character=(\S*)', 90, after=began)
        state = self.avatar_state()
        avatar = (self.processes_state().get('avatar') or {})
        ok = error is None and state.get('visible') is True and avatar.get('state') == 'running'
        self.step('show', ok, error or (None if ok else 'visible=%s avatar=%s' % (state.get('visible'), avatar.get('state'))),
                  hello_s=round(at - began, 3) if at else None, avatar_state=state, avatar_process=avatar.get('state'))

    # pages
    def routes(self):
        for route in ROUTES:
            row = dict(route=route, shots={}, error_page=False, console=[])
            for width, height in SIZES:
                self.step_name = 'route %s %dx%d' % (route, width, height)
                seen = len(self.result['console'])
                try:
                    self.page.send('Emulation.setDeviceMetricsOverride', dict(width=width, height=height, deviceScaleFactor=1, mobile=False))
                    self.page.send('Page.bringToFront')
                    if route in DEV_ROUTES: self.page.evaluate("localStorage.setItem('ef.devMode', '1')")
                    self.page.evaluate("location.hash = %s" % json.dumps('#' + route))
                    time.sleep(2.5)
                    hash_now = self.page.evaluate('location.hash')
                    visibility = self.page.evaluate("document.visibilityState + (document.hasFocus() ? ' focused' : ' unfocused')")
                    row.setdefault('visibility', {})['%dx%d' % (width, height)] = visibility
                    # A hidden page draws no clock ticks and asks for no character preview, so its shot proves nothing.
                    if not visibility.startswith('visible'):
                        row.setdefault('errors', []).append('page hidden at %dx%d' % (width, height))
                    elif route == '/character':
                        live = self.page.evaluate('''new Promise(done => { const t0 = Date.now(); (function poll() {
                            if (document.querySelector('[data-preview-stage][data-live]')) return done(true);
                            if (Date.now() - t0 > 10000) return done(false); setTimeout(poll, 200); })(); })''', 15)
                        if not live:
                            row.setdefault('errors', []).append('character preview not live within 10 s at %dx%d' % (width, height))
                    body = self.page.evaluate("document.body ? document.body.innerText.slice(0, 4000) : ''") or ''
                    shot = self.page.send('Page.captureScreenshot', dict(format='png'), 30)
                    path = self.out / 'shots' / ('%s-%dx%d.png' % (route.strip('/') or 'root', width, height))
                    path.write_bytes(base64.b64decode(shot['data']))
                    row['shots']['%dx%d' % (width, height)] = str(path)
                    row['hash'] = hash_now
                    if '当前页面发生错误' in body or '页面不存在' in body: row['error_page'] = True
                    if hash_now != '#' + route: row.setdefault('errors', []).append('landed on %s at %dx%d' % (hash_now, width, height))
                except Failure as e:
                    row.setdefault('errors', []).append(str(e))
                row['console'] += self.result['console'][seen:]
            row['ok'] = not row['error_page'] and 'errors' not in row and len(row['shots']) == len(SIZES) \
                and not any(c['kind'] == 'exception' for c in row['console'])
            self.result['routes'].append(row)
            self.step('route ' + route, row['ok'], None if row['ok'] else
                      '; '.join(row.get('errors', []) + (['error page'] if row['error_page'] else [])
                                + [c['kind'] + ': ' + str(c['text'])[:200] for c in row['console'] if c['kind'] == 'exception']) or None,
                      console_errors=len(row['console']))
        self.page.evaluate("localStorage.removeItem('ef.devMode')")
        try: self.page.send('Emulation.clearDeviceMetricsOverride')
        except Failure: pass
        self.page.evaluate("location.hash = '#/home'")

    # end
    def quit(self):
        self.step_name = 'quit'
        began = time.time()
        error = None
        try:
            self.bridge("(b.app.action('quit'), true)", 10)
        except Failure as e:
            error = str(e)  # the page may go away before it answers
        if self.page: self.page.close()
        try:
            code = self.proc.wait(60)
        except subprocess.TimeoutExpired:
            code = None
        left = self.leftover()
        by_quit_after = any('QUIT_AFTER' in line for line in self.log_lines())
        ok = code == 0 and not left and not by_quit_after
        self.step('quit', ok, None if ok else '; '.join(filter(None, [
            error, 'app still running 60 s after quit' if code is None else None if code == 0 else 'exit code %d' % code,
            'quit by --quit-after' if by_quit_after else None,
            ('%d process(es) left: ' % len(left)) + ' | '.join(left) if left else None])),
            exit_code=code, duration_s=round(time.time() - began, 3))

    def leftover(self):
        pattern = ''.join(c if c.isalnum() or c in '/_-' else '[' + c + ']' for c in str(self.support))
        deadline = time.monotonic() + 15
        while True:
            run = subprocess.run(['pgrep', '-fl', pattern], capture_output=True, text=True)
            left = sorted(set(run.stdout.splitlines()))
            if not left or time.monotonic() >= deadline: return left
            time.sleep(0.5)

    def kill_rest(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try: self.proc.wait(20)
            except subprocess.TimeoutExpired: self.proc.kill()
        if getattr(self, 'support', None) is None: return
        for line in self.leftover():
            try: os.kill(int(line.split()[0]), signal.SIGKILL)
            except (ProcessLookupError, ValueError): pass

    def renderer_report(self):
        lines = self.log_lines()
        exits = [line for line in lines if re.search(r'exit child=avatar|STATUS avatar=(failed|backoff)', line)]
        statuses = [line for line in lines if 'STATUS avatar=' in line]
        trouble = [line[:400] for line in self.log_lines('avatar.log') if not line.startswith('{') and AVATAR_TROUBLE.search(line)]
        errors = []
        for name in ('error.jsonl', 'agentd-error.jsonl'):
            path = self.support / 'logs' / name
            if path.is_file(): errors += [dict(file=name, record=line) for line in path.read_text(errors='replace', encoding='utf-8').splitlines() if line.strip()]
        self.result['renderer'] = dict(exits=exits, statuses=statuses, avatar_log_trouble=trouble[:50], error_records=errors[:50])
        self.step('renderer.no_exit', not exits and not trouble, None if not exits and not trouble else
                  ' | '.join((exits + trouble)[:5]))

    def usage(self):
        db = self.db()
        if db is None:
            self.result['usage'] = dict(note='没有 agentd.sqlite')
            return
        try:
            rows = [json.loads(e)['attrs'] for (e,) in db.execute("SELECT event FROM trace_events WHERE kind = 'model.finished'")]
        finally:
            db.close()
        costs = [r['cost_usd'] for r in rows if isinstance(r.get('cost_usd'), (int, float))]
        self.result['usage'] = dict(calls=len(rows), input_tokens=sum(r.get('input_tokens') or 0 for r in rows),
                                    output_tokens=sum(r.get('output_tokens') or 0 for r in rows),
                                    cached_tokens=sum(r.get('cached_tokens') or 0 for r in rows),
                                    cost_usd=round(sum(costs), 6) if costs else '未记录',
                                    models=sorted({r.get('model') for r in rows if r.get('model')}))

    def keep_logs(self):
        logs = self.out / 'logs'
        logs.mkdir(exist_ok=True)
        for source in (self.support / 'logs').glob('*') if (self.support / 'logs').is_dir() else []:
            if source.is_file(): shutil.copy2(source, logs / source.name)
        for name in ('agentd.sqlite', 'agentd.sqlite-wal', 'agentd.sqlite-shm'):
            source = self.support / 'agentd' / name
            if source.is_file(): shutil.copy2(source, logs / name)
        for name in ('server.out', 'sidecar.out'):
            source = self.support / 'agentd/gsv_cpp/logs' / name
            if source.is_file(): shutil.copy2(source, logs / ('gsv_' + name))
        if self.config is not None: shutil.copy2(self.config, logs / 'config.json')

    def run(self):
        try:
            self.prepare()
            self.launch()
            self.cold_start()
            self.attach()
            first, second = self.characters[:2]
            self.say('first_1', first)
            self.say('first_2', first)
            self.switch(second)
            self.say('second_1', second)
            self.hide_say_show()
            self.routes()
            self.quit()
        except Failure as e:
            self.result['error'] = str(e)
            self.step(self.step_name, False, str(e))
        except Exception as e:  # noqa: BLE001 - the report must still be written
            self.result['error'] = '%s: %s' % (type(e).__name__, e)
            self.step(self.step_name, False, self.result['error'])
        finally:
            self.kill_rest()
            if getattr(self, 'support', None) is not None:
                self.renderer_report()
                self.voice_base_report()
                self.usage()
                self.keep_logs()
            self.result['ok'] = self.result['error'] is None and all(s['ok'] for s in self.result['steps'])
            (self.out / 'result.json').write_text(json.dumps(self.result, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
            (self.out / 'README.md').write_text(readme(self.result), encoding='utf-8')
            if getattr(self, 'work', None) is not None and not self.args.keep:
                shutil.rmtree(self.work, ignore_errors=True)
        return 0 if self.result['ok'] else 1


# --- README ---------------------------------------------------------------------------------------------------------------

def _s(v):
    return '—' if v is None else '%.2f s' % v


def _cell(text):
    return str(text).replace('|', '\\|').replace('\n', ' ')


def readme(r):
    out = ['# Mac 打包版端到端（%s）' % (r.get('started_at') or '未启动'), '',
           '包：`%s`。驱动：`tools/qa/packaged_e2e.py`（临时支持目录 `%s`，agentd 端口 %d，DevTools 端口 %d；内核设置只读拷自已装 app：%s）。'
           % (r['app'], r.get('support_dir'), r['port'], r['cdp_port'], json.dumps(r.get('kernel'), ensure_ascii=False)),
           '时刻：冷启动从启动外壳算起；对话从 agentd.sqlite 表 trace_events 的 input.received 算起（出字 model.first_token，'
           '出声 speech.first_audio，播放 playback.started）。单次样本。', '',
           '## 步骤', '', '| 步骤 | 结果 | 时刻 / 耗时 | 错误 |', '|---|---|---|---|']
    for s in r['steps']:
        timing = []
        for key, word in (('t_s', '时刻'), ('duration_s', '耗时'), ('hello_s', 'hello'), ('first_token_s', '出字'),
                          ('first_audio_s', '出声'), ('playback_s', '播放')):
            if s.get(key) is not None: timing.append('%s %s' % (word, _s(s[key])))
        if s.get('renderer_ms') is not None: timing.append('渲染器换角色 %d ms' % s['renderer_ms'])
        out.append('| %s | %s | %s | %s |' % (_cell(s['name']), '通过' if s['ok'] else '失败', '，'.join(timing) or '—',
                                             _cell(s.get('error') or '')[:300]))
    out += ['', '## 对话', '', '隐藏中渲染器按设计关闭，播放由渲染器做，所以 hidden_1 没有播放时刻。', '',
            '| 句子 | 角色 | 出字 | 出声 | 播放 | 结束 | 回复 |', '|---|---|---|---|---|---|---|']
    for t in r['turns']:
        out.append('| %s | %s | %s | %s | %s | %s | %s |' % (t['label'], t['character'], _s(t.get('first_token_s')), _s(t.get('first_audio_s')),
                                                             _s(t.get('playback_s')), _cell(t.get('settled') or t.get('error') or '—'),
                                                             _cell(t.get('reply') or '')))
    out += ['', '## 页面', '', '视口用 DevTools 的 Emulation.setDeviceMetricsOverride 设成 800×600 / 1280×800（主窗口最小 900×600）。', '',
            '| 路由 | 结果 | console 错误 | 页面可见性 | 截图 |', '|---|---|---|---|---|']
    for row in r['routes']:
        out.append('| %s | %s | %d | %s | %s |' % (row['route'], '能打开' if row['ok'] else '失败', len(row['console']),
                                                   '，'.join(sorted(set((row.get('visibility') or {}).values()))) or '—',
                                              ' '.join('[%s](%s)' % (k, os.path.relpath(v, Path(r['out']) if 'out' in r else '.')) for k, v in row['shots'].items())))
    out += ['', '## console 错误与未捕获异常', '']
    if r['console']:
        out += ['| 步骤 | 类型 | 内容 |', '|---|---|---|'] + ['| %s | %s | %s |' % (_cell(c['step']), c['kind'], _cell(str(c['text'])[:300])) for c in r['console']]
    else:
        out.append('无。')
    rend = r.get('renderer') or {}
    changed = r.get('voice_base_changed') or []
    out += ['', '## 已装 app 的语音底模', '']
    if changed:
        out += ['本轮改写了已装 app 的 voice-base 里下列声线清单（应在临时支持目录的克隆里注册），ar 指向本轮的临时角色库时，'
                '临时目录删除后这些路径失效：', '']
        out += ['- `%s` → `%s`' % (c['manifest'], c['ar']) for c in changed]
    elif 'voice_base_changed' in r:
        out.append('未改动：本轮的声线注册在临时支持目录里的 voice-base 克隆中。')
    else:
        out.append('未检查。')
    out += ['', '## 渲染器', '', '退出 / 失败：' + ('；'.join('`%s`' % x for x in rend.get('exits', [])) or '无'),
            '', 'avatar.log 异常行：' + ('；'.join('`%s`' % x[:200] for x in rend.get('avatar_log_trouble', [])) or '无'),
            '', '错误记录（error.jsonl / agentd-error.jsonl）：%d 条' % len(rend.get('error_records', []))]
    u = r.get('usage') or {}
    out += ['', '## 模型用量', '', '调用 %s 次，输入 %s token（另有缓存 %s），输出 %s token，花费 %s，模型 %s。' % (
        u.get('calls', '—'), u.get('input_tokens', '—'), u.get('cached_tokens', '—'), u.get('output_tokens', '—'),
        u['cost_usd'] if isinstance(u.get('cost_usd'), str) else '$%.4f' % u['cost_usd'] if 'cost_usd' in u else '未记录',
        '、'.join(u.get('models') or []) or '—')]
    out += ['', '总结：%s%s' % ('全部通过' if r['ok'] else '有失败', '' if not r.get('error') else '（中止：%s）' % r['error']), '']
    return '\n'.join(out)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--app', type=Path, required=True, help='the Agentic Complex.app to run (a copy; it is not changed)')
    parser.add_argument('--out', type=Path, required=True, help='directory for result.json, README.md, shots/ and logs/')
    parser.add_argument('--port', type=int, default=48815, help="the run's agentd port (default 48815)")
    parser.add_argument('--cdp-port', type=int, default=48816, help="Chromium's DevTools port (default 48816)")
    parser.add_argument('--quit-after', type=int, default=600, help="the shell's --quit-after backstop in seconds (1-600, default 600)")
    parser.add_argument('--library', type=Path, default=main_checkout() / '.local/library',
                        help='character library the packages are cloned from, read only (default: the main checkout\'s .local/library)')
    parser.add_argument('--keep', action='store_true', help='keep the temporary support dir')
    args = parser.parse_args(argv)
    if not 1 <= args.quit_after <= 600: parser.error('--quit-after must be 1-600')
    run = Run(args)
    run.result['out'] = str(Path(args.out).resolve())
    return run.run()


if __name__ == '__main__':
    sys.exit(main())
