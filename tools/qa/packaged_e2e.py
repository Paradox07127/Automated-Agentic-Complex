#!/usr/bin/env python3
"""End-to-end run of a packaged Mac app: a real model reply, real speech, the real renderer on screen and every page.

Usage (opens real windows, so under the gpu lock and in the background):
  tools/platform/gpu-lock.sh e2e python3 -I tools/qa/packaged_e2e.py --app <Agentic Complex.app> --out <dir>

The components the app leaves to download come from components/ beside it, as release.py writes them. Without voice.gsv there
the run starts the app, opens every page and quits, and she is not asked to speak.

Not in the gate: it takes the desktop and the speakers and spends real model calls (haiku) on the user's login.
It runs on a temporary support dir and a library of copied packages. Of the installed app's data it only reads
agentd/character-runtime.json and the voice base, which it clones. Its pages are driven through window.agenticComplex over
the DevTools protocol.

Writes <out>/result.json, <out>/shots/*.png and <out>/logs/. Exits 1 when a step failed, 3 when every step passed but a
value of BUDGET is over its limit or was not measured, else 0. Times of a turn come from activity.sqlite trace_events,
input.received being 0. The cold start is the median of STARTS starts.
"""
import argparse
import base64
import datetime
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(REPO / 'tools/qa'), str(REPO / 'tools/dev/live_e2e')]
from artifact_smoke import (ELECTRON_ARGUMENTS, FORBIDDEN_PORT, SmokeFailure as Failure,  # noqa: E402
                            app_executable, base_config, components, compose, processes)
import cdp  # noqa: E402
from gate import main_checkout  # noqa: E402

INSTALLED_STATE = Path.home() / 'Library/Application Support/AgenticComplex/agentd'
VOICE_BASE = INSTALLED_STATE.parent / 'voice-base'
ROUTES = ('/home', '/overview', '/chat', '/memory', '/character', '/features', '/settings', '/tasks', '/inbox', '/onboarding', '/diag')
# Pages the shipped app opens only in 开发者模式 (devMode.ts, off by default there).
DEV_ROUTES = ('/diag',)
SIZES = ((800, 600), (1280, 800))
LINES = {
    'first_1': '你好，用一句话介绍一下你自己。',
    'first_2': '今天过得怎么样？一句话回答就好。',
    'second_1': '你好，你是谁？一句话回答。',
    'hidden_1': '我把你先藏起来一会儿，你还在吗？一句话回答。',
}
# {what: (limit, unit)}, the user's performance budget.
BUDGET = {'cold_start': (3, 's'), 'first_text': (1.5, 's'), 'first_sound': (2, 's'), 'character_switch': (8, 's'),
          'idle_cpu': (30, '% of a core'), 'private_memory': (1, 'GB')}
STARTS = 3
IDLE_S = 30
# Renderer trouble in avatar.log's text lines (its JSON stats lines carry counters named like these).
AVATAR_TROUBLE = re.compile(r'nonfinite|crash|fatal|panic|abort|traceback|\berror:', re.I)


# What a page call raises when the page throws, goes away or does not answer.
PAGE_ERRORS = (OSError, RuntimeError)
PAGE_TIMEOUT = 90
PLAYBACK_ENDS = ('playback.ended', 'playback.interrupted')


def port_listening(port):
    run = subprocess.run(['lsof', '-nP', '-iTCP:%d' % port, '-sTCP:LISTEN'], capture_output=True, text=True)
    return run.stdout.strip()


def avatar_log_time(line):
    """Epoch seconds of an avatar.log line's leading local timestamp (NSLog's), else None."""
    m = re.match(r'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) ', line)
    return datetime.datetime.strptime(m.group(1), '%Y-%m-%d %H:%M:%S.%f').timestamp() if m else None


def log_time(line):
    m = re.match(r'(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d) ', line)
    return datetime.datetime.fromisoformat(m.group(1)).timestamp() if m else None


def library_characters(library):
    """(ids, package files) of the library's default character and the next two in its order."""
    doc = json.loads((library / 'current.json').read_text(encoding='utf-8'))
    default, packages = doc.get('default_character'), {row['id']: library / row['package'] for row in doc['characters']}
    ids = [default, *[cid for cid in packages if cid != default][:2]]
    if default not in packages or len(ids) < 2: raise Failure(f'{library} needs a default character and one to switch to')
    return ids, [packages[cid] for cid in ids]


def kernel_settings(state):
    source = INSTALLED_STATE / 'character-runtime.json'
    settings = json.loads(source.read_text(encoding='utf-8'))
    settings.update(backend='claude', provider='', model='haiku', effort='low')
    state.mkdir(parents=True, exist_ok=True)
    (state / 'character-runtime.json').write_text(json.dumps(settings) + '\n', encoding='utf-8')
    return {k: settings.get(k) for k in ('backend', 'runtime_source', 'auth_source', 'model', 'effort', 'max_budget_usd')}


def build_config(app, support, port, character):
    parts = components(app, support)
    config = base_config(app, parts, support, port)
    config.update(character=character, mute=False, voice_provider='gsv_cpp', onboarding_done=True,
                  ui_language='zh-Hans')
    if 'voice.gsv' in parts:
        payload, entry = parts['voice.gsv']
        config.update(gsv_server=str(payload / entry['server']), gsv_sidecar_script=str(payload / entry['sidecar']))
    payload, entry = parts['voice.breeze']
    config.update(breeze_server=str(payload / entry['server']))
    return config


def agentd_command_line(state_dir):
    run = subprocess.run(['ps', '-ww', '-ax', '-o', 'args='], capture_output=True, text=True)
    return next((line for line in run.stdout.splitlines() if '--state-dir %s ' % state_dir in line), None)


def cpu_seconds(pids):
    out = subprocess.run(['ps', '-o', 'time=', '-p', ','.join(map(str, pids))], capture_output=True, text=True).stdout
    return sum(sum(float(part) * 60 ** n for n, part in enumerate(reversed(row.strip().split(':')))) for row in out.splitlines())


def private_bytes(pids):
    """{process name: the summed physical footprint of its processes}, which leaves out what they share with others."""
    argv = ['footprint', '-f', 'bytes', *(arg for pid in pids for arg in ('-p', str(pid)))]
    read = lambda: subprocess.run(argv, capture_output=True, text=True, timeout=60).stdout  # noqa: E731
    try:
        out = read()
    except subprocess.TimeoutExpired:  # on a loaded Mac footprint now and then never ends; the next one does
        out = read()
    sizes, name = {}, ''
    for line in out.splitlines():
        if head := re.match(r'(.+) \[\d+\]: ', line): name = head[1]
        elif size := re.match(r'\s*phys_footprint: (\d+) B', line): sizes[name] = sizes.get(name, 0) + int(size[1])
    return sizes


def budget(values):
    """[{what, value, limit, unit, verdict}] of BUDGET; a value nobody measured is 'not measured'."""
    return [dict(what=what, value=values.get(what), limit=limit, unit=unit,
                 verdict='not measured' if values.get(what) is None else 'over' if values[what] > limit else 'within')
            for what, (limit, unit) in BUDGET.items()]


class Run:
    def __init__(self, args):
        self.args = args
        self.app = Path(os.path.realpath(args.app))
        self.out = Path(args.out).resolve()
        self.result = dict(schema='endfield-packaged-e2e/v1', app=str(self.app), port=args.port, cdp_port=args.cdp_port,
                           started_at=None, steps=[], turns=[], routes=[], console=[], renderer=dict(), usage=None, budget=None,
                           ok=False, error=None)
        self.cold_starts = []
        self.idle = {}
        self.t0 = None
        self.config = None
        self.proc = None
        self.page = None
        self._step_name = 'setup'
        self.work = self.support = None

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
        path = self.support / 'agentd/activity.sqlite'
        if not path.is_file(): return None
        return sqlite3.connect('%s?mode=ro' % path.as_uri(), uri=True, timeout=5)

    def last_trace_row(self):
        db = self.db()
        if db is None: return 0
        try: return db.execute('SELECT COALESCE(MAX(id), 0) FROM trace_events').fetchone()[0]
        except sqlite3.Error as e: raise Failure('activity.sqlite trace read: %s' % e)
        finally: db.close()

    @staticmethod
    def voice_manifests():
        return {str(m): m.read_bytes() for m in VOICE_BASE.glob('*/voices/*/manifest.json') if m.is_file()}

    def voice_base_report(self):
        """The installed voice base's manifests the run changed; its agentd should register its voices in the clone."""
        changed, now = [], self.voice_manifests()
        for path in sorted(set(self.voices_before) | set(now)):
            data = now.get(path)
            if self.voices_before.get(path) == data: continue
            try: ar = json.loads(data).get('ar') if data is not None else None
            except ValueError: ar = None
            changed.append(dict(manifest=path, ar=ar, into_run=bool(ar) and Path(str(ar)).is_relative_to(self.work), removed=data is None))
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
        self.characters, packages = library_characters(args.library)
        self.settings = build_config(self.app, self.support, args.port, self.characters[0])
        compose(self.settings, packages)
        self.config = self.support / 'config.json'
        self.config.write_text(json.dumps(self.settings, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')

    def launch(self):
        env = {k: v for k, v in os.environ.items() if k != 'ELECTRON_RUN_AS_NODE'}
        self.t0 = time.time()
        self.result['started_at'] = datetime.datetime.fromtimestamp(self.t0).astimezone().isoformat(timespec='seconds')
        with open(self.out / 'launch.log', 'ab') as out:
            self.proc = subprocess.Popen([str(app_executable(self.app)), '--config', str(self.config),
                                          '--quit-after', str(self.args.quit_after),
                                          '--remote-debugging-port=%d' % self.args.cdp_port, *ELECTRON_ARGUMENTS],
                                         env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT)

    def cold_start(self):
        if not self.wait_log(r'STARTED pid=(\d+)', 60, self.t0)[1]: raise Failure('companion.log has no STARTED line within 60 s')
        at, m = self.wait_log(r'STATUS agentd=(running|failed\S*)', 120, self.t0)
        agentd_ok = bool(m) and m.group(1) == 'running'
        self.step('cold_start.agentd_running', agentd_ok, None if agentd_ok else (m.group(0) if m else 'no STATUS agentd=running within 120 s'),
                  t_s=round(at - self.t0, 3) if at else None)
        if not agentd_ok: raise Failure('agentd did not start')
        self.breeze_server()
        at, m = self.wait_log(r'HOSTLINK hello character=(\S*)', 180, self.t0)
        self.step('cold_start.renderer_hello', bool(m), None if m else 'no HOSTLINK hello within 180 s',
                  t_s=round(at - self.t0, 3) if at else None, character=m.group(1) if m else None)
        presented = self.first_presented(self.t0, 30)
        self.step('cold_start.renderer_first_frame', presented is not None, None if presented else 'avatar.log has no first_presented within 30 s',
                  t_s=round(presented - self.t0, 3) if presented else None)
        if presented is not None: self.cold_starts.append(presented - self.t0)

    def restart(self):
        """Ends this start and begins the next one on the same data."""
        self.kill_rest()
        self.launch()

    def measure_idle(self):
        self.step_name = 'idle'
        # The app and every process under it; the renderer and agentd are its children.
        rows = [line.split() for line in subprocess.run(['ps', '-axo', 'pid=,ppid='], capture_output=True, text=True).stdout.splitlines()]
        pids = [self.proc.pid]
        for pid in pids: pids += [int(child) for child, parent in rows if int(parent) == pid]
        time.sleep(IDLE_S)
        before, began = cpu_seconds(pids), time.monotonic()
        time.sleep(IDLE_S)
        idle_cpu = round(100 * (cpu_seconds(pids) - before) / (time.monotonic() - began), 1)
        memory = self.result['private_bytes'] = private_bytes(pids)
        self.idle = dict(idle_cpu=idle_cpu, private_memory=round(sum(memory.values()) / 1e9, 3) or None)

    def budget_report(self):
        turns = [turn for turn in self.result['turns'] if turn['ok']]
        def median(key):
            values = [turn[key] for turn in turns if turn.get(key) is not None]
            return round(statistics.median(values), 3) if values else None
        switches = [s['duration_s'] for s in self.result['steps'] if s['name'].startswith('switch.') and s['ok']]
        rows = self.result['budget'] = budget(dict(self.idle, first_text=median('first_token_s'), first_sound=median('first_audio_s'),
            cold_start=round(statistics.median(self.cold_starts), 3) if len(self.cold_starts) == STARTS else None,
            character_switch=max(switches, default=None)))
        for row in rows: print('BUDGET %-18s %s (limit %s %s): %s' % (row['what'], row['value'], row['limit'], row['unit'], row['verdict']), flush=True)
        return all(row['verdict'] == 'within' for row in rows)

    def breeze_server(self):
        server = self.settings['breeze_server']
        line = agentd_command_line(self.support / 'agentd')
        error = ('voice.breeze has no %s' % server if not Path(server).is_file()
                 else 'no agentd process with --state-dir %s' % (self.support / 'agentd') if line is None
                 else None if '--breeze-server %s' % server in line else 'agentd runs without --breeze-server %s' % server)
        self.step('cold_start.breeze_server', error is None, error, server=server)

    def first_presented(self, after, seconds):
        deadline = time.monotonic() + seconds
        while True:
            for line in self.log_lines('avatar.log'):
                at = avatar_log_time(line)
                if 'AAC_HOSTLINK first_presented' in line and at is not None and at >= after: return at
            if time.monotonic() >= deadline: return None
            time.sleep(0.25)

    def attach(self):
        """The main window's page, which another page's bridge opens when the app has not."""
        deadline = time.monotonic() + 60
        while not (targets := cdp.targets(self.args.cdp_port)):
            if time.monotonic() > deadline: raise Failure('DevTools port %d did not answer' % self.args.cdp_port)
            time.sleep(0.5)
        self.result['targets_at_start'] = [dict(type=t.get('type'), url=t.get('url'), title=t.get('title')) for t in targets]
        main, asked, deadline = self.main_target(targets), False, time.monotonic() + 30
        while main is None and time.monotonic() < deadline:
            for t in () if asked else cdp.targets(self.args.cdp_port):
                if t.get('type') != 'page' or not t.get('webSocketDebuggerUrl'): continue
                page = cdp.Page(t['webSocketDebuggerUrl'])
                # A page that still loads has no bridge yet.
                asked = page.evaluate("window.agenticComplex?.window?.openMain && "
                                      "(window.agenticComplex.window.openMain('/home'), true)")
                page.close()
                if asked: break
            time.sleep(0.5)
            main = self.main_target(cdp.targets(self.args.cdp_port))
        if main is None: raise Failure('no main window page among the DevTools targets')
        self.page = cdp.Page(main['webSocketDebuggerUrl'], PAGE_TIMEOUT)
        self.page.on_event = self.on_event
        for domain in ('Runtime.enable', 'Log.enable', 'Page.enable'): self.page.call(domain)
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

    @property
    def step_name(self):
        return self._step_name

    @step_name.setter
    def step_name(self, name):
        # The page's events are read only during a call: those of the step that ends are read before the next one's name.
        if self.page: self.try_bridge('0')
        self._step_name = name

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
            at = p.get('timestamp') or p['entry']['timestamp']
            entry.update(step=self.step_name, at_s=round(at / 1000 - self.t0, 3))
            self.result['console'].append(entry)

    def bridge(self, call):
        return self.page.evaluate('(async () => { const b = window.agenticComplex; return %s; })()' % call)

    def try_bridge(self, call):
        """(value, None), or (None, why the call failed)."""
        try: return self.bridge(call), None
        except PAGE_ERRORS as e: return None, str(e) or type(e).__name__

    def say(self, label, character, wait_s=150, playback=True):
        """One /say; `playback` false while the character is hidden: her renderer, which plays speech, is closed then."""
        self.step_name = 'say.' + label
        text = LINES[label]
        before = self.last_trace_row()
        sent = time.time()
        reply, error = self.try_bridge("await b.agentd.request('POST', '/say', %s)"
                                       % json.dumps(dict(text=text, source='text'), ensure_ascii=False))
        reply = reply or dict(status=0, error=dict(code='exception', detail=error))
        turn = dict(label=label, character=character, text=text, sent_at_s=round(sent - self.t0, 3), say_status=reply.get('status'),
                    say_error=reply.get('error'))
        if reply.get('status') != 202:
            turn.update(ok=False, error='/say answered %s %s' % (reply.get('status'), json.dumps(reply.get('error') or reply.get('body'), ensure_ascii=False)))
            self.result['turns'].append(turn)
            self.step('say.' + label, False, turn['error'])
            return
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

    def turn_events(self, after_row):
        db = self.db()
        if db is None: return []
        try:
            row = db.execute("SELECT trace_id FROM trace_events WHERE id > ? AND kind = 'input.received'"
                             " AND json_extract(event, '$.attrs.source') = 'text' ORDER BY id LIMIT 1", (after_row,)).fetchone()
            if row is None: return []
            columns = ('trace_id', 'producer', 'producer_epoch', 'kind', 'status', 't_wall')
            return [dict(json.loads(e), _text=t, **dict(zip(columns, rest))) for e, t, *rest in db.execute(
                f'SELECT event, text, {", ".join(columns)} FROM trace_events WHERE trace_id = ? ORDER BY id', (row[0],))]
        except sqlite3.Error as e:
            self.trace_error = str(e)
            return []
        finally:
            db.close()

    @staticmethod
    def turn_done(events, playback):
        kinds = {e['kind'] for e in events}
        if 'turn.settled' not in kinds: return False
        if 'playback.interrupted' in kinds: return True  # the clauses after it are never spoken
        # A clause is over when its playback is, or its synthesis when nothing plays it.
        over = {e['attrs']['clause_id'] for e in events if e['kind'] in PLAYBACK_ENDS
                or e['kind'] == 'speech.finished' and (not playback or e.get('status') != 'ok')}
        return {e['attrs']['clause_id'] for e in events if e['kind'] == 'speech.requested'} <= over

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
        # The end of her last clause, or that of the first one that was not played to its end (None: it has none).
        ends = {e['attrs']['clause_id']: e for e in events if e['kind'] in PLAYBACK_ENDS}
        ended = None
        for clause in [e['attrs']['clause_id'] for e in events if e['kind'] == 'speech.requested']:
            ended = ends.get(clause)
            if ended is None or ended['kind'] != 'playback.ended' or ended.get('status') != 'ok': break
        settled = first(lambda e: e['kind'] == 'turn.settled')
        line = first(lambda e: e['kind'] == 'line.parsed')
        rel = lambda e: None if e is None else self._gap(received, e)  # noqa: E731
        failures = [dict(kind=e['kind'], status=e.get('status'), attrs={k: v for k, v in e['attrs'].items() if k not in ('text',)})
                    for e in events if e.get('status') not in (None, 'ok')]
        reply = None
        if line is not None:
            reply = (line.get('_text') and json.loads(line['_text']).get('text')) or line['attrs'].get('text')
            if isinstance(reply, dict): reply = None
        return dict(trace_id=received['trace_id'], model_started_s=rel(started), first_token_s=rel(token), model_finished_s=rel(finished),
                    first_audio_s=rel(audio), playback_s=rel(played), playback_end_s=rel(ended),
                    playback_end=ended and dict(kind=ended['kind'], status=ended.get('status')), settled_s=rel(settled),
                    settled=settled['attrs'].get('state') if settled else None, reply=reply,
                    model=finished['attrs'].get('model') if finished else None, failures=failures or None, events=len(events))

    def switch(self, cid):
        self.step_name = 'switch.' + cid
        began = time.time()
        result, error = self.try_bridge('await b.character.switchTo(%s)' % json.dumps(cid))
        result = result or dict(ok=False, reason='exception', detail=error)
        took = round(time.time() - began, 3)
        at, m = self.wait_log(r'AVATAR agentd character=%s changed' % re.escape(cid), 60, after=began)
        ok = bool(result.get('ok') and m)
        error = None if ok else json.dumps(result, ensure_ascii=False) if not result.get('ok') else \
            'agentd did not change to %s within 60 s' % cid
        self.step('switch.' + cid, ok, error, duration_s=took, result=result,
                  avatar_state=self.avatar_state())

    def avatar_state(self):
        state, error = self.try_bridge('await b.app.runtime()')
        return dict(state['avatar'], visible=not state['visibility']['hidden']) if state else dict(error=error)

    def set_visible(self, visible):
        """(call error, avatar_state, renderer process state, seconds to her renderer's hello when shown)."""
        began = time.time()
        _, error = self.try_bridge('await b.avatar.setVisible(%s)' % json.dumps(visible))
        at = None
        if visible: at, _ = self.wait_log(r'HOSTLINK hello character=(\S*)', 90, after=began)
        else: time.sleep(3)
        runtime = self.try_bridge('await b.app.runtime()')[0]
        return error, self.avatar_state(), runtime and runtime['processes']['avatar']['state'], at and round(at - began, 3)

    def hide_say_show(self):
        self.step_name = 'hide'
        error, state, process, _ = self.set_visible(False)
        self.step('hide', error is None and state.get('visible') is False, error, avatar_state=state, avatar_process=process)
        self.say('hidden_1', self.characters[1], playback=False)
        self.step_name = 'show'
        error, state, process, hello = self.set_visible(True)
        ok = error is None and state.get('visible') is True and process == 'running'
        self.step('show', ok, error or (None if ok else 'visible=%s avatar=%s' % (state.get('visible'), process)),
                  hello_s=hello, avatar_state=state, avatar_process=process)

    def routes(self):
        for route in ROUTES:
            row = dict(route=route, shots={}, error_page=False, console=[])
            for width, height in SIZES:
                self.step_name = 'route %s %dx%d' % (route, width, height)
                seen = len(self.result['console'])
                try:
                    self.page.call('Emulation.setDeviceMetricsOverride', width=width, height=height,
                                   deviceScaleFactor=1, mobile=False)
                    self.page.call('Page.bringToFront')
                    if route in DEV_ROUTES: self.page.evaluate("window.agenticComplex.settings.save({dev: true}).then(() => true)")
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
                            if (Date.now() - t0 > 10000) return done(false); setTimeout(poll, 200); })(); })''')
                        if not live:
                            row.setdefault('errors', []).append('character preview not live within 10 s at %dx%d' % (width, height))
                    fault = self.page.evaluate("document.querySelector('[data-page-fault]') !== null")
                    shot = self.page.call('Page.captureScreenshot', format='png')
                    path = self.out / 'shots' / ('%s-%dx%d.png' % (route.strip('/') or 'root', width, height))
                    path.write_bytes(base64.b64decode(shot['data']))
                    row['shots']['%dx%d' % (width, height)] = str(path)
                    row['hash'] = hash_now
                    if fault: row['error_page'] = True
                    if hash_now != '#' + route: row.setdefault('errors', []).append('landed on %s at %dx%d' % (hash_now, width, height))
                except PAGE_ERRORS as e:
                    row.setdefault('errors', []).append(str(e))
                row['console'] += self.result['console'][seen:]
            row['ok'] = not row['error_page'] and 'errors' not in row and len(row['shots']) == len(SIZES) \
                and not any(c['kind'] == 'exception' for c in row['console'])
            self.result['routes'].append(row)
            self.step('route ' + route, row['ok'], None if row['ok'] else
                      '; '.join(row.get('errors', []) + (['error page'] if row['error_page'] else [])
                                + [c['kind'] + ': ' + str(c['text'])[:200] for c in row['console'] if c['kind'] == 'exception']) or None,
                      console_errors=len(row['console']))
        self.page.evaluate("window.agenticComplex.settings.save({dev: false}).then(() => true)")
        self.page.call('Emulation.clearDeviceMetricsOverride')
        self.page.evaluate("location.hash = '#/home'")

    def quit(self):
        self.step_name = 'quit'
        began = time.time()
        # The page may go away before it answers.
        _, error = self.try_bridge("(b.app.action('quit'), true)")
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
        deadline = time.monotonic() + 15
        while (left := processes(self.support)) and time.monotonic() < deadline: time.sleep(0.5)
        return left

    def kill_rest(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try: self.proc.wait(20)
            except subprocess.TimeoutExpired: self.proc.kill()
        if self.support is None: return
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
            return
        try:
            rows = [json.loads(e)['attrs'] for (e,) in db.execute("SELECT event FROM trace_events WHERE kind = 'model.finished'")]
        finally:
            db.close()
        costs = [r['cost_usd'] for r in rows if isinstance(r.get('cost_usd'), (int, float))]
        self.result['usage'] = dict(calls=len(rows), input_tokens=sum(r.get('input_tokens') or 0 for r in rows),
                                    output_tokens=sum(r.get('output_tokens') or 0 for r in rows),
                                    cached_tokens=sum(r.get('cached_tokens') or 0 for r in rows),
                                    cost_usd=round(sum(costs), 6) if costs else None,
                                    models=sorted({r.get('model') for r in rows if r.get('model')}))

    def keep_logs(self):
        logs = self.out / 'logs'
        logs.mkdir(exist_ok=True)
        for source in (self.support / 'logs').glob('*') if (self.support / 'logs').is_dir() else []:
            if source.is_file(): shutil.copy2(source, logs / source.name)
        for name in (store + end for store in ('agentd.sqlite', 'activity.sqlite') for end in ('', '-wal', '-shm')):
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
            for _ in range(STARTS - 1):
                self.restart()
                self.cold_start()
            self.attach()
            self.measure_idle()
            if 'gsv_server' in self.settings:
                first, second = self.characters[:2]
                self.say('first_1', first)
                self.say('first_2', first)
                self.switch(second)
                self.say('second_1', second)
                self.hide_say_show()
            self.routes()
            self.quit()
        except Exception as e:  # noqa: BLE001 - the report must still be written
            self.result['error'] = str(e) if isinstance(e, Failure) else '%s: %s' % (type(e).__name__, e)
            self.step(self.step_name, False, self.result['error'])
        finally:
            for collect in (self.kill_rest, *(() if self.support is None else (
                    self.renderer_report, self.voice_base_report, self.usage, self.keep_logs))):
                try: collect()
                except Exception as e:  # noqa: BLE001 - the others, the report and the cleanup still run
                    self.step(collect.__name__, False, '%s: %s' % (type(e).__name__, e))
            self.result['ok'] = self.result['error'] is None and all(s['ok'] for s in self.result['steps'])
            within = self.budget_report()
            (self.out / 'result.json').write_text(json.dumps(self.result, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
            if self.work is not None and not self.args.keep:
                shutil.rmtree(self.work, ignore_errors=True)
        return 1 if not self.result['ok'] else 0 if within else 3


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--app', type=Path, required=True, help='the Agentic Complex.app to run (a copy; it is not changed)')
    parser.add_argument('--out', type=Path, required=True, help='directory for result.json, shots/ and logs/')
    parser.add_argument('--port', type=int, default=48815, help="the run's agentd port (default 48815)")
    parser.add_argument('--cdp-port', type=int, default=48816, help="Chromium's DevTools port (default 48816)")
    parser.add_argument('--quit-after', type=int, default=600, help="the shell's --quit-after backstop in seconds (1-600, default 600)")
    parser.add_argument('--library', type=Path, default=main_checkout(REPO) / '.local/library',
                        help='character library the packages are cloned from, read only (default: the main checkout\'s .local/library)')
    parser.add_argument('--keep', action='store_true', help='keep the temporary support dir')
    args = parser.parse_args(argv)
    if not 1 <= args.quit_after <= 600: parser.error('--quit-after must be 1-600')
    return Run(args).run()


if __name__ == '__main__':
    sys.exit(main())
