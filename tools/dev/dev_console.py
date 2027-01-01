#!/usr/bin/env python3
"""Local dev console: the web dev server and the real Electron shell, which supervises agentd, the renderer and the helper,
each from a chosen worktree, with the shell's pages from vite. Open http://127.0.0.1:48780/; see docs/development.md.
Arguments are passed on to the shell after the default ones (SHELL_ARGS), except the console's own:
  --release-renderer  the release renderer build (macOS; Windows has one build, so it changes nothing there)
  --attention         leaves --no-attention out of the default arguments: the shell then reads the user's windows and
                      input as the app does, which her giving way, window scene and press reports need
  --python PATH       the Python agentd runs with (default: on macOS the main checkout's agent/.venv; on Windows
                      $AGENTD_PYTHON, else the main checkout's agent\\.venv\\Scripts\\python.exe)
  --catalog PATH      the character library (default: the console's own copy of the release profile's library, or an
                      empty library when it names none, in .local/dev-library of the main checkout)
  --check             starts everything with a temporary support dir, waits for vite, the builds, agentd's health and
                      the renderer's hello when a character is drawn, prints one DEV-CONSOLE-CHECK line and
                      stops everything
  --help, -h          prints this and exits
A start that fails before the shell runs and agentd answers (a step, a config error in the shell's log, a shell that
ended, an agentd that is not ready after two minutes) prints one line and exits 1."""
from contextlib import closing, suppress
from datetime import datetime
import functools
import http.client
import http.server
import json
import ntpath
import os
from pathlib import Path
import shutil
import signal
import re
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools/release'))
sys.path.insert(0, str(ROOT / 'tools/platform'))
sys.path.insert(0, str(ROOT / 'tools/dev'))
import fifo_lock  # noqa: E402
from inspect_activity import read_only  # noqa: E402
from release import default_profile  # noqa: E402
import where  # noqa: E402
MAIN = Path(subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                                    text=True, encoding='utf-8').strip()).parent
RUN = MAIN / '.local/cache/dev-console'
DEV_LIBRARY = MAIN / '.local/dev-library'
PORT, AGENTD_PORT, WEB_PORT, REVIEW_PORT, DEBUG_PORT = 48780, 48790, 5190, 48781, 9333
LOG_TAIL = 262144
RECORD_ROWS = 1000
FIELD_CHARS = 400
STATE_DIR = RUN / 'agentd-state'
SUPPORT_DIR = RUN / 'support'
CONFIG = SUPPORT_DIR / 'config.json'
LOCK_DIR = fifo_lock.lock_dir()
NOTES = MAIN / 'notes/ui-feedback/index.md'
GATE_STATUS = MAIN / '.local/gate-daemon/status.json'
GATE_FLAKY = MAIN / '.local/gate-daemon/flaky.jsonl'
GATE_DAEMON_LOGS = MAIN / '.local/gate-daemon/logs'
LAND_LOGS = MAIN / '.local/gate-logs'
RECEIPTS = MAIN / '.local/gate-receipts'
GATE_LOCKS = ('gate', 'land', 'private-build', 'gpu', 'runner', 'runner-win', 'pack')
FAILURE_LINES, FAILURE_BLOCKS = 40, 20
# Test runs leave push-to-talk and the observation samplers off, so the helper registers no key and samples nothing.
# The rest is for ui_review.mjs: its way into the main window, which must go on drawing under the browser that shows it.
SHELL_ARGS = ['--no-push-to-talk', '--no-attention', f'--remote-debugging-port={DEBUG_PORT}',
              '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
# 'debug', or 'release' with --release-renderer: the renderer at the app's frame rate, a whole-module recompile per edit.
RENDERER_BUILD = 'debug'
RENDERER = 'private/renderer'


def voice_engine():
    # The staging script replaces its folders in here on every launch, including a temporary --check.
    return STATE_DIR.parent / 'voice-engine'


def frame_log():
    """The JSONL file agentd records what it and its AI engines send each other in (AGENTD_FRAME_LOG, character_agent/harness/transport.py)."""
    return STATE_DIR / 'harness-frames.jsonl'


def companion_log():
    return SUPPORT_DIR / 'logs/companion.log'


def renderer_sources(checkout):
    return (checkout / RENDERER).is_dir()


def tail(path, limit, start=0):
    """The text of the last limit bytes of path, past byte start and from a whole line; '' without the file."""
    if not path.exists():
        return ''
    with path.open('rb') as f:
        size = f.seek(0, os.SEEK_END)
        f.seek(max(start, size - limit))
        data = f.read()
    if size - limit > start:
        data = data.partition(b'\n')[2]
    return data.decode('utf-8', errors='replace')


def size_of(path):
    return path.stat().st_size if path.exists() else 0


# --python when given; --catalog when given, else main() sets dev_catalog().
PYTHON = CATALOG = None
# How long --check waits for each step, in seconds.
CHECK_SECONDS = {'vite': 1800, 'builds': 1800, 'agentd health': 120, 'renderer hello': 120}
# Hosts a request may name (DNS rebinding).
HOSTS = {f'{h}:{PORT}' for h in ('127.0.0.1', 'localhost')}
ORIGINS = {'http://' + h for h in HOSTS}
# The checkouts of the parts the shell runs; changing one restarts the shell.
PARTS = {'agentd': str(ROOT), 'renderer': str(ROOT)}


class Refused(Exception):
    """A run that would use the installed app's data."""


def installed_dirs(home, platform=sys.platform, env=None):
    ids = json.loads((ROOT / 'protocol/ids.json').read_text(encoding='utf-8'))
    if platform == 'win32':
        # app/electron/src/main/platform/index.ts defaultDirs.
        env = os.environ if env is None else env
        roaming = env.get('APPDATA') or ntpath.join(str(home), 'AppData', 'Roaming')
        local = env.get('LOCALAPPDATA') or ntpath.join(str(home), 'AppData', 'Local')
        return [ntpath.join(roaming, ids['bundle']['companion']), ntpath.join(roaming, 'Agentic Complex'),
                ntpath.join(local, 'Agentic Complex')]
    ids = ids['dirs']
    return [home / ids['companion_support'], home / ids['agentd_state'], home / ids['web_logs'],
            home / 'Library/Application Support/Agentic Complex']


def inside(path, directory, platform=sys.platform):
    if platform == 'win32':
        # realpath resolves a junction, which abspath leaves in place.
        path, directory = (ntpath.normcase(os.path.realpath(str(p))) for p in (path, directory))
        return path == directory or path.startswith(directory.rstrip('\\') + '\\')
    resolved, real = Path(os.path.realpath(path)), Path(os.path.realpath(directory))
    return resolved == real or real in resolved.parents


def check_isolated(support, state, args, home=None, platform=sys.platform, env=None):
    """Raises Refused when the shell would use the installed app's data, or args name another config."""
    if '--config' in args:
        raise Refused('the shell arguments may not name --config; the console writes its own')
    for path in (support, state):
        for installed in installed_dirs(home or Path.home(), platform, env):
            if inside(path, installed, platform):
                raise Refused(f'{path} is in the installed app\'s {installed}')


def dev_catalog(platform=sys.platform):
    """current.json of the console's own copy of the release library, which takes the console's imports; a changed release
    library replaces it, imports dropped. An empty library when the profile names none; None without the one it names."""
    named = json.loads(default_profile(ROOT).read_text(encoding='utf-8'))['character_catalog']
    release = MAIN / named if named is not None else None
    if release is not None and not release.is_file():
        return None
    pin = release.read_bytes() if release is not None else b''
    stamp = DEV_LIBRARY / '.release-current.json'
    if not (stamp.is_file() and stamp.read_bytes() == pin):
        shutil.rmtree(DEV_LIBRARY, ignore_errors=True)
        if release is None:
            subprocess.run([agentd_python(platform), '-I', str(ROOT / 'agent/agentd/character_tool.py'), 'compose',
                            '--output', str(DEV_LIBRARY)], check=True, capture_output=True)
        elif platform == 'darwin':
            subprocess.run(['cp', '-c', '-R', release.parent, DEV_LIBRARY], check=True)
        else:
            shutil.copytree(release.parent, DEV_LIBRARY)
        stamp.write_bytes(pin)
    return str(DEV_LIBRARY / 'current.json')


def worktrees():
    # From this checkout: MAIN is no repository when the common dir is a bare one, as on the build host.
    return [{'path': fields['worktree'], 'head': fields.get('HEAD', '')[:12],
             'branch': fields.get('branch', 'detached').removeprefix('refs/heads/')}
            for fields in where.worktrees(str(ROOT)) if 'worktree' in fields and 'prunable' not in fields]


def agentd_python(platform=sys.platform):
    if PYTHON:
        return PYTHON
    if platform != 'win32':
        return str(MAIN / 'agent/.venv/bin/python')
    if os.environ.get('AGENTD_PYTHON'):
        return os.environ['AGENTD_PYTHON']
    venv = MAIN / 'agent/.venv/Scripts/python.exe'
    if not venv.exists():
        raise ValueError(f'no agentd Python: no {venv}; pass --python or set AGENTD_PYTHON')
    return str(venv)


def shell_config(existing, agentd, renderer, platform=sys.platform):
    if platform == 'win32':
        host = renderer / RENDERER / 'windows/build'
        executable = host / 'efw.exe'
    else:
        host = renderer / RENDERER / 'host/.build' / RENDERER_BUILD
        executable = host / 'metal-avatar-host'
    config = {**(existing or {}),
              'agentd_dir': str(agentd / 'agent/agentd'), 'python': agentd_python(platform),
              'agentd_port': AGENTD_PORT, 'support_dir': str(SUPPORT_DIR), 'agentd_state_dir': str(STATE_DIR),
              'character_catalog': CATALOG, 'avatar_app': str(host),
              'avatar_executable': str(executable)}
    if not renderer_sources(renderer):
        config.pop('avatar_app'); config.pop('avatar_executable')
    engine = voice_engine()
    server = engine / 'bin' / ('gsv_server.exe' if platform == 'win32' else 'gsv_server')
    if server.is_file():
        config.update(gsv_server=str(server), gsv_sidecar_script=str(engine / 'text-frontend/tools/text_sidecar.py'))
    else:
        config.pop('gsv_server', None); config.pop('gsv_sidecar_script', None)
    breeze = engine / 'breeze' / ('breeze-server.exe' if platform == 'win32' else 'breeze-server')
    if breeze.is_file():
        config['breeze_server'] = str(breeze)
    else:
        config.pop('breeze_server', None)
    return config


def write_config(agentd, renderer, platform=sys.platform):
    SUPPORT_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    existing = json.loads(CONFIG.read_text(encoding='utf-8')) if CONFIG.exists() else None
    temporary = CONFIG.with_name('config.json.tmp')
    temporary.write_text(json.dumps(shell_config(existing, agentd, renderer, platform), indent=2, ensure_ascii=False),
                         encoding='utf-8')
    temporary.chmod(0o600)
    temporary.replace(CONFIG)
    return CONFIG


def shell_command(checkout, args, platform=sys.platform):
    electron = checkout / 'app/electron'
    # Windows Electron rejects a positional value (such as the seconds after --quit-after) after a URL.
    rest = [electron, '--config', CONFIG, *args, '--dev-web-server', f'http://127.0.0.1:{WEB_PORT}']
    if platform == 'win32':
        return [electron / 'node_modules/electron/dist/electron.exe', *rest]
    # --yield: a gate or probe run that queues for the gpu stops the shell until it is done.
    return [ROOT / 'tools/platform/gpu-lock.sh', '--yield', f'devconsole:{checkout.name}', electron / 'node_modules/.bin/electron',
            *rest]


def end_group(proc):
    """Kills what is left in the group that _spawn gave proc, also after proc itself has ended."""
    if sys.platform == 'win32':
        fifo_lock.release_child(proc)
    else:
        with suppress(ProcessLookupError, PermissionError):  # Darwin: EPERM for zombies only
            os.killpg(proc.pid, signal.SIGKILL)


def wait_for_web():
    deadline = time.time() + 60
    while not web_listening():
        if COMPONENTS['web'].snapshot()['phase'] == 'preparing':  # npm still installs the packages
            deadline = time.time() + 60
        if time.time() > deadline:
            raise OSError(f'vite is not listening on port {WEB_PORT} after 60 s')
        time.sleep(0.5)


class Component:
    """One child process started from a chosen checkout; `generation` makes a stop win over a start still preparing."""

    def __init__(self, name):
        self.name, self.log = name, RUN / f'{name}.log'
        self.checkout = self.proc = None
        self.args = list(SHELL_ARGS)
        self.phase, self.started, self.generation = 'stopped', None, 0
        # {component or part: the checkout's HEAD} at the last start; the shell's includes the parts it was built with.
        self.built = None
        self.mark = 0
        self.lock = threading.Lock()
        # Held through a whole start or stop: between its stop and its start, another start could run a second process.
        self.turn = threading.RLock()

    def snapshot(self):
        with self.lock:
            phase = self.phase
            if (self.name == 'shell' and phase == 'running' and self.proc and self.proc.poll() is None
                    and os.environ.get(fifo_lock.variable('gpu')) != '1'  # else this console runs inside the lock
                    and (gpu := fifo_lock.holders('gpu', LOCK_DIR))
                    and not any(h['pid'] == self.proc.pid for h in gpu)):
                phase = 'gpuHold'
            return {'name': self.name, 'phase': phase, 'checkout': self.checkout, 'started': self.started, 'args': self.args,
                    'built': self.built, 'pid': self.proc.pid if self.proc and self.proc.poll() is None else None}

    def start(self, checkout, args=None):
        with self.turn:
            self.stop()
            heads = {t['path']: t['head'] for t in worktrees()}
            with self.lock:
                self.generation += 1
                self.checkout, self.phase, self.started = checkout, 'preparing', time.time()
                self.built = {self.name: heads.get(checkout)}
                if self.name == 'shell':
                    self.built.update({part: heads.get(path) for part, path in PARTS.items()})
                    self.mark = size_of(companion_log())
                if args is not None:
                    self.args = list(args)
                generation = self.generation
        threading.Thread(target=self._run, args=(generation, Path(checkout)), daemon=True).start()

    def _spawn(self, generation, command, **kw):
        with self.lock:
            if generation != self.generation:
                return None
            with self.log.open('ab') as log:
                log.write(f'\n$ {" ".join(map(str, command))}\n'.encode())
                log.flush()
                # Its own group; on Windows a job, which also ends with this console.
                group = {} if sys.platform == 'win32' else {'start_new_session': True}
                self.proc = fifo_lock.start_child([str(c) for c in command], stdout=log, stderr=subprocess.STDOUT,
                                                  stdin=subprocess.DEVNULL, **group, **kw)
            return self.proc

    def _run(self, generation, checkout):
        try:
            for command, kw, mode in self.steps(checkout):
                if mode == 'call':
                    if generation != self.generation:
                        return
                    command()
                    continue
                proc = self._spawn(generation, command, **kw)
                if proc is None:
                    return
                if mode == 'run':
                    with self.lock:
                        if generation == self.generation:
                            self.phase = 'running'
                proc.wait()
                # Now, not in stop(): once the group is empty, its number can become another program's.
                end_group(proc)
                if mode == 'wait' and proc.returncode != 0:
                    return self._finish(generation, f'failed(exit {proc.returncode})')
                if mode == 'run':
                    return self._finish(generation, 'stopped' if proc.returncode in (0, -signal.SIGTERM) else f'failed(exit {proc.returncode})')
        except (OSError, ValueError, KeyError) as e:
            self._finish(generation, f'failed({e})')

    def _finish(self, generation, phase):
        with self.lock:
            if generation == self.generation:
                self.phase = phase

    def steps(self, checkout, platform=sys.platform):
        """[(command, Popen kwargs, 'wait' | 'run')] or [(callable, {}, 'call')]: preparation, then the long-running process."""
        npm, npx = ('npm.cmd', 'npx.cmd') if platform == 'win32' else ('npm', 'npx')
        npm_ci = [sys.executable, '-I', ROOT / 'tools/platform/npm_ci.py']
        if self.name == 'web':
            web = checkout / 'web'
            env = {**os.environ, 'EF_DEV_HMR_PORT': str(WEB_PORT)}
            return [([*npm_ci, web, '--engine-strict'], {}, 'wait'), ([npx, 'vite', '--host', '127.0.0.1', '--port', WEB_PORT, '--strictPort'], {'cwd': web, 'env': env}, 'run')]
        if self.name == 'review':
            env = {**os.environ, 'EF_REVIEW_CDP': f'http://127.0.0.1:{DEBUG_PORT}', 'EF_REVIEW_PORT': str(REVIEW_PORT)}
            return [(['node', checkout / 'tools/dev/ui_review.mjs'], {'env': env}, 'run')]
        electron, agentd, renderer = checkout / 'app/electron', Path(PARTS['agentd']), Path(PARTS['renderer'])
        steps = [([*npm_ci, electron], {}, 'wait'),
                 # npm_ci.py runs no install script, so the Electron runtime is left out; a runtime that is there stays.
                 (['node', electron / 'node_modules/electron/install.js'], {'cwd': electron}, 'wait')]
        if platform == 'win32':
            helper = [
                # Into <checkout>\.local\build\helper-windows, where helperExecutable looks in a repo launch.
                (['cmd', '/d', '/c', 'build.bat'], {'cwd': checkout / 'app/helpers/windows'}, 'wait'),
            ]
            builds = [(['cmd', '/d', '/c', 'run.bat'], {'cwd': renderer / RENDERER / 'windows'}, 'wait')]
        else:
            mac = checkout / 'app/helpers/mac'
            helper = [
                (['swift', 'build', '-c', 'release', '--package-path', mac], {}, 'wait'),
                (['bash', mac / 'third_party.sh', mac / '.build/release'], {}, 'wait'),
            ]
            builds = [
                # The host package links the prebuilt static libraries of the core and host-common; swift build does not make them.
                (['make', '-C', renderer / RENDERER, 'libs'], {}, 'wait'),
                # Debug by default: release compiles MetalAvatarHost as one whole module, so any edit recompiles all of it.
                (['swift', 'build', *(['-c', 'release'] if RENDERER_BUILD == 'release' else []),
                  '--package-path', renderer / RENDERER / 'host', '--product', 'metal-avatar-host'], {}, 'wait'),
            ]
        env = {**os.environ, 'AGENTD_FRAME_LOG': str(frame_log())}
        if not renderer_sources(renderer):
            builds = []
        return steps + [
            ([npm, 'run', 'build'], {'cwd': electron}, 'wait'),
            *helper, *builds,
            ([sys.executable, '-I', checkout / 'tools/dev/voice_engine.py', voice_engine()], {}, 'wait'),
            # Without it, offline for example, she finds memories by their words only.
            (lambda: subprocess.run([agentd_python(platform), '-I', agentd / 'tools/release/meaning_model.py']), {}, 'call'),
            (lambda: write_config(agentd, renderer, platform), {}, 'call'),
            (wait_for_web, {}, 'call'),
            (shell_command(checkout, self.args, platform), {'env': env}, 'run'),
        ]

    def stop(self):
        with self.turn:
            with self.lock:
                self.generation += 1
                proc, self.proc = self.proc, None
                shell = self.name == 'shell' and self.phase == 'running'
                self.phase = 'stopped'
            if proc and proc.poll() is None:
                try:
                    if sys.platform == 'win32':
                        # No signals: the whole tree at once, so the shell does not stop its children in order.
                        end_group(proc)
                    # fifo_lock.py passes the SIGTERM to the launcher, which quits the app in order; killing the group would not.
                    elif shell:
                        os.kill(proc.pid, signal.SIGTERM)
                    else:
                        os.killpg(proc.pid, signal.SIGTERM)
                    # Past fifo_lock's own deadline: killed sooner, it would leave the launcher's group running.
                    proc.wait(timeout=fifo_lock.STOP_S + 2 * fifo_lock.POLL_S)
                except (ProcessLookupError, subprocess.TimeoutExpired):
                    pass
                end_group(proc)
                proc.wait()


COMPONENTS = {name: Component(name) for name in ('web', 'shell', 'review')}
LOGS = {'web': RUN / 'web.log', 'review': RUN / 'review.log', 'shell': RUN / 'shell.log', 'companion': SUPPORT_DIR / 'logs/companion.log',
        'agentd': SUPPORT_DIR / 'logs/agentd.log', 'renderer': SUPPORT_DIR / 'logs/avatar.log', 'helper': SUPPORT_DIR / 'logs/helper.log'}


def fields(values):
    out = []
    for key, value in values.items():
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(',', ':'))
        text = ' '.join(text.split())
        out.append(f'{key}={text[:FIELD_CHARS] + "…" if len(text) > FIELD_CHARS else text}')
    return ' '.join(out)


def trace_lines():
    """One line per trace event, oldest first, without the behavior tick, logged every few seconds."""
    path = STATE_DIR / 'activity.sqlite'
    if not path.exists():
        return []
    with closing(read_only(path)) as db:
        rows = db.execute("SELECT t_wall, kind, status, trace_id, turn_id, event, text FROM trace_events WHERE kind != 'behavior.ticked' "
                          "ORDER BY id DESC LIMIT ?", (RECORD_ROWS,)).fetchall()
    lines = []
    for at, kind, status, trace, turn, event, text in reversed(rows):
        event = json.loads(event)
        extra = {**event.get('attrs', {}), **({'duration_ms': event['duration_ms']} if 'duration_ms' in event else {}),
                 **(json.loads(text) if text else {})}
        lines.append(' '.join(filter(None, [at, kind, status if status != 'ok' else '', f'trace={trace[:8]}', turn and f'turn={turn}', fields(extra)])))
    return lines


def run_lines():
    path = STATE_DIR / 'character-agent/runs.sqlite'
    if not path.exists():
        return []
    with closing(read_only(path)) as db:
        events = db.execute('SELECT at, run_id, kind, metadata FROM character_run_events ORDER BY at DESC LIMIT ?',
                            (RECORD_ROWS,)).fetchall()
        items = db.execute('SELECT updated_at, run_id, kind, status, name, summary, text FROM character_run_items '
                           'ORDER BY updated_at DESC LIMIT ?', (RECORD_ROWS,)).fetchall()
    rows = [(at, f'run={run} {kind} {fields(json.loads(metadata))}') for at, run, kind, metadata in events]
    rows += [(at, ' '.join(filter(None, [f'run={run}', f'item.{kind}', status, name, fields({'text': summary or text})])))
             for at, run, kind, status, name, summary, text in items]
    rows.sort(key=lambda row: row[0])
    return [f'{datetime.fromtimestamp(at).astimezone().isoformat(timespec="milliseconds")} {line}'
            for at, line in rows[-RECORD_ROWS:]]


# A frame value longer than this, or on more than one line, is shown as an indented block of at most FRAME_BLOCK_LINES.
FRAME_INLINE_CHARS, FRAME_BLOCK_LINES = 160, 200
FRAME_TAIL = 4 * 1024 * 1024


def frame_lines():
    lines = []
    # Not the text after the last line break: agentd may be appending it.
    for raw in tail(frame_log(), FRAME_TAIL).split('\n')[:-1][-RECORD_ROWS:]:
        record = json.loads(raw)
        frame = {k: v for k, v in record['frame'].items() if k not in ('v', 'seq')}
        head = [record['at'], '→' if record['dir'] == 'out' else '←', record['backend'], f'pid={record["pid"]}',
                str(frame.pop('type', None) or frame.pop('method', 'answer')), *([f'run={frame.pop("run_id")}'] if 'run_id' in frame else [])]
        blocks = {}
        for key, value in frame.items():
            text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(',', ':'))
            if len(text) > FRAME_INLINE_CHARS or '\n' in text:
                blocks[key] = (text if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=1)).splitlines()
            else:
                head.append(f'{key}={text}')
        lines.append(' '.join(head))
        for key, block in blocks.items():
            lines.append(f'    {key}:')
            lines += [f'    │ {line}' for line in block[:FRAME_BLOCK_LINES]]
            if len(block) > FRAME_BLOCK_LINES:
                lines.append(f'    │ … {len(block) - FRAME_BLOCK_LINES} more lines in {frame_log()}')
    return lines


RECORDS = {'trace': (trace_lines, lambda: STATE_DIR / 'activity.sqlite'),
           'runs': (run_lines, lambda: STATE_DIR / 'character-agent/runs.sqlite'),
           'frames': (frame_lines, frame_log)}


def stop_all():
    """The shell first: its pages and the renderer's link go before vite does."""
    for name in ('review', 'shell', 'web'):
        COMPONENTS[name].stop()


# The first line of one failure in the formats the gate's suite logs use: unittest, node:test TAP, Playwright, vitest.
FAILURE_START = re.compile(r'(?:FAIL|ERROR): |\s*not ok |\s+\d+\) \[| FAIL  ')
# What ends a failure when no other one follows: unittest's count, TAP's closing line, Playwright's and vitest's totals.
FAILURE_END = re.compile(r'Ran \d+ tests? |={20,}$|  \.\.\.$|\s+\d+ (?:failed|passed|flaky|skipped)\b|⎯| Test Files ')
LAND_RUN = re.compile(r'== run (\d+): (\w+) on main (\w+)')


def failure_blocks(text):
    blocks, block = [], None
    for line in text.splitlines():
        if FAILURE_START.match(line):
            block = [line]
            blocks.append(block)
        elif block is not None and FAILURE_END.match(line):
            block = None
        elif block is not None and len(block) < FAILURE_LINES:
            block.append(line)
    return blocks


def failure_excerpt(path):
    """The failing parts of a suite's log or directory of module logs; a log without a failure line gives its end."""
    logs = sorted(path.glob('*.log')) if path.is_dir() else [path]
    found = []
    for log in logs:
        blocks = failure_blocks(log.read_text(encoding='utf-8', errors='replace'))
        found += [(log.name if path.is_dir() else None, block) for block in blocks]
    if not found and not path.is_dir():
        return '\n'.join(path.read_text(encoding='utf-8', errors='replace').splitlines()[-FAILURE_LINES:])
    parts = [([f'── {name}'] if name else []) + block for name, block in found[:FAILURE_BLOCKS]]
    if len(found) > FAILURE_BLOCKS:
        parts.append([f'… {len(found) - FAILURE_BLOCKS} more failures'])
    return '\n\n'.join('\n'.join(part) for part in parts)


def gate_log_allowed(path):
    """Whether path is where gate.py keeps logs: under the gate daemon's logs, or in a host-gate.* directory of the temp dir."""
    real, temp = Path(os.path.realpath(path)), Path(os.path.realpath(tempfile.gettempdir()))
    return inside(real, GATE_DAEMON_LOGS) or any(p.parent == temp and p.name.startswith('host-gate.') for p in (real, *real.parents))


def read_json(path):
    """The JSON in path; None when the file is missing or half written."""
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


@functools.lru_cache(maxsize=256)
def commits_since(base, sha):
    out = subprocess.run(['git', '-C', str(MAIN), 'log', '--format=%h %s', f'{base}..{sha}'], capture_output=True, text=True,
                         encoding='utf-8').stdout
    return [dict(zip(('sha', 'subject'), line.split(' ', 1))) for line in out.splitlines()]


def gate_suites(receipt, logs):
    return [{'id': s['id'], 'status': s['status'], 'seconds': s['seconds'], 'tests': s['tests'], 'failures': s['failures'],
             'cached': bool(s['cached']), 'lines': s['lines'], 'log': str(logs / s['log']) if logs and s['log'] else None}
            for s in (read_json(receipt) or {}).get('suites', [])]


def daemon_suites(run):
    """The suites of a daemon run from its receipt, or its red ones alone once the receipt is pruned."""
    receipt = Path(run['receipt'])
    if receipt.exists():
        return gate_suites(receipt, receipt.parent)
    return [{'id': suite, 'status': 'FAIL', 'seconds': None, 'tests': None, 'failures': None, 'cached': False, 'lines': [],
             'log': run['logs'].get(suite)} for suite in run['red']]


def land_batch():
    """The gate runs in the newest land.py log that has one, None without; a run without a result still goes."""
    for log in sorted(LAND_LOGS.glob('land-*.log'), key=lambda p: p.stat().st_mtime, reverse=True):
        lines = log.read_text(encoding='utf-8', errors='replace').splitlines()
        if any(LAND_RUN.fullmatch(line) for line in lines):
            break
    else:
        return None
    runs = []
    for line in lines:
        if head := LAND_RUN.fullmatch(line):
            runs.append({'n': int(head[1]), 'sha': head[2], 'main': head[3], 'result': None, 'logs': None, 'receipt': None})
        elif runs and line.startswith('logs: '):
            runs[-1]['logs'] = Path(line.removeprefix('logs: '))
        elif runs and line.startswith('receipt: '):
            runs[-1]['receipt'] = Path(line.removeprefix('receipt: '))
        elif runs and line in ('GATE PASS', 'GATE FAIL'):
            runs[-1]['result'] = line.removeprefix('GATE ')
    return {'log': str(log), 'updated': log.stat().st_mtime, 'runs': [
        {'n': r['n'], 'sha': r['sha'], 'main': r['main'], 'result': r['result'], 'commits': commits_since(r['main'], r['sha']),
         # The receipt's directory is the main checkout's: the batch worktree links it.
         'suites': gate_suites(RECEIPTS / r['receipt'].parent.name / r['receipt'].name, r['logs']) if r['receipt'] else []}
        for r in runs]}


def gate_state():
    status = read_json(GATE_STATUS) or {}
    locks = []
    for name in GATE_LOCKS:
        tickets = fifo_lock.queue(name, LOCK_DIR)
        holders = [{'label': t['label'], 'since': t['since'], 'pid': t['pid']} for t in tickets if t['holding']]
        locks.append({'name': name, 'holders': holders, 'waiting': len(tickets) - len(holders)})
    sha, _, subject = subprocess.run(['git', '-C', str(MAIN), 'log', '-1', '--format=%H %s', 'main'], capture_output=True,
                                     text=True, encoding='utf-8').stdout.strip().partition(' ')
    daemon_runs = [{'key': key, 'sha': status[key]['sha'], 'result': status[key]['result'], 'suites': daemon_suites(status[key])}
                   for key in ('daily', 'mac') if (status.get(key) or {}).get('receipt')]
    keys = ('current', 'current_win', 'daily', 'mac', 'win')
    refs = subprocess.run(['git', '-C', str(MAIN), 'for-each-ref', '--format=%(refname:lstrip=2) %(objectname)', 'refs/endfield/'],
                          capture_output=True, text=True, encoding='utf-8').stdout
    flaky = GATE_FLAKY.read_text(encoding='utf-8').splitlines() if GATE_FLAKY.is_file() else []
    # A run whose process was stopped is over.
    daemon = {k: status[k] for k in keys if status.get(k) and fifo_lock.alive(status[k].get('pid', os.getpid()))}
    return {'main': {'sha': sha, 'subject': subject}, 'daemon': daemon,
            'green': dict(line.split() for line in refs.splitlines()),
            'flaky': [json.loads(line) for line in flaky[-5:]], 'locks': locks, 'land': land_batch(), 'daemon_runs': daemon_runs}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def _send(self, status, kind, data):
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _json(self, status, value):
        self._send(status, 'application/json; charset=utf-8', json.dumps(value, ensure_ascii=False).encode())

    def _allowed(self):
        origin = self.headers.get('Origin')
        if self.headers.get('Host') not in HOSTS or (origin is not None and origin not in ORIGINS):
            self._json(403, {'error': 'forbidden_origin'})
            return False
        return True

    def _body(self):
        length = int(self.headers.get('Content-Length') or 0)
        value = json.loads(self.rfile.read(length) or b'{}')
        if not isinstance(value, dict):
            raise ValueError('expected a JSON object')
        return value

    def do_GET(self):
        if not self._allowed():
            return
        path, _, query = self.path.partition('?')
        if path == '/':
            self._send(200, 'text/html; charset=utf-8', (Path(__file__).parent / 'console.html').read_bytes())
        elif path == '/api/state':
            owner = ', '.join(h['label'] for h in fifo_lock.holders('gpu', LOCK_DIR)) or None
            components = {n: c.snapshot() for n, c in COMPONENTS.items()}
            running, renderer = components['shell']['phase'] == 'running', renderer_sources(Path(PARTS['renderer']))
            self._json(200, {'worktrees': worktrees(), 'components': components, 'parts': PARTS, 'gpu_lock': owner,
                             'config': str(CONFIG), 'catalog': CATALOG, 'renderer_build': RENDERER_BUILD,
                             'ports': {'console': PORT, 'web': WEB_PORT, 'agentd': AGENTD_PORT, 'review': REVIEW_PORT},
                             'logs': {**{n: str(p) for n, p in LOGS.items()}, **{n: str(f()) for n, (_, f) in RECORDS.items()}},
                             'has_renderer': renderer,
                             'open_notes': sum(line.startswith('- [ ]') for line in NOTES.read_text(encoding='utf-8').splitlines()) if NOTES.exists() else 0,
                             'agentd': agentd_health() if running else None,
                             'renderer': renderer_link(COMPONENTS['shell'].mark) if running and renderer else None})
        elif path == '/api/log' and (name := query.removeprefix('component=')) in {**LOGS, **RECORDS}:
            if name in RECORDS:
                try:
                    data = '\n'.join(RECORDS[name][0]()).encode()
                except sqlite3.Error as e:
                    data = f'cannot read {RECORDS[name][1]()}: {e}'.encode()
            else:
                data = tail(LOGS[name], LOG_TAIL).encode()
            self._send(200, 'text/plain; charset=utf-8', data)
        elif path == '/api/gate':
            self._json(200, gate_state())
        elif path == '/api/gate/failure':
            log = Path(urllib.parse.parse_qs(query).get('log', [''])[0])
            if not gate_log_allowed(log):
                return self._json(403, {'error': 'forbidden_path'})
            if not log.exists():
                return self._json(404, {'error': 'log_gone'})
            self._send(200, 'text/plain; charset=utf-8', failure_excerpt(log).encode())
        else:
            self._json(404, {'error': 'not_found'})

    def do_POST(self):
        if not self._allowed():
            return
        try:
            message = self._body()
        except ValueError as e:
            return self._json(400, {'error': 'invalid_body', 'detail': str(e)})
        name = message.get('component')
        if self.path == '/api/start' and (name in COMPONENTS or name in PARTS):
            if message.get('checkout') not in {t['path'] for t in worktrees()}:
                return self._json(400, {'error': 'unknown_checkout'})
            args = message.get('args')
            if args is not None and not (isinstance(args, list) and all(isinstance(a, str) for a in args)):
                return self._json(400, {'error': 'invalid_args'})
            try:
                check_isolated(SUPPORT_DIR, STATE_DIR, args or [])
            except Refused as e:
                return self._json(400, {'error': 'refused', 'detail': str(e)})
            if name in PARTS:
                PARTS[name] = message['checkout']
                shell = COMPONENTS['shell']
                if shell.checkout:
                    shell.start(shell.checkout)
            else:
                COMPONENTS[name].start(message['checkout'], args if name == 'shell' else None)
            self._json(200, {})
        elif self.path == '/api/stop' and name in COMPONENTS:
            COMPONENTS[name].stop()
            self._json(200, {})
        else:
            self._json(404, {'error': 'not_found'})


def web_listening():
    try:
        socket.create_connection(('127.0.0.1', WEB_PORT), timeout=1).close()
        return True
    except OSError:
        return False


def shell_running():
    return COMPONENTS['shell'].snapshot()['phase'] == 'running'


def agentd_health():
    """agentd's /health object ({status, degraded, …}); None when it does not answer with one."""
    # http.client, not urllib: no system proxy between here and 127.0.0.1.
    connection = http.client.HTTPConnection('127.0.0.1', AGENTD_PORT, timeout=2)
    try:
        connection.request('GET', '/health')
        value = json.loads(connection.getresponse().read())
        return value if isinstance(value, dict) else None
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def agentd_ready():
    return (agentd_health() or {}).get('status') == 'ok'


def renderer_link(start):
    """The last renderer launch decision or link event in companion.log past byte `start`."""
    for line in reversed(tail(companion_log(), LOG_TAIL, start).splitlines()):
        if idle := re.search(r' supervisor: avatar idle=(empty|text)$', line):
            return {'state': idle[1], 'character': None}
        if ' supervisor: STATUS avatar=starting' in line:
            break
        if hello := re.search(r'HOSTLINK hello character=(\S+)', line):
            return {'state': 'connected', 'character': hello[1]}
        if 'HOSTLINK avatar disconnected' in line:
            return {'state': 'disconnected', 'character': None}
        if 'HOSTLINK avatar connected' in line:
            return {'state': 'connecting', 'character': None}
    return {'state': 'waiting', 'character': None}


def startup_failure(log_start):
    """Why the start failed; None while it has not."""
    for name in ('web', 'shell'):
        component = COMPONENTS[name]
        with component.lock:
            phase, ended = component.phase, component.phase == 'stopped' and component.proc  # stop() leaves no proc
        if phase.startswith('failed') or ended:
            return f'{name} {"ended" if ended else phase}; log {component.log}'
    return next((f'shell config: {line.strip()}; log {companion_log()}'
                 for line in tail(companion_log(), LOG_TAIL, log_start).splitlines() if 'ERROR config' in line), None)


def watch_startup(server, log_start, failed):
    up = None  # since when the shell has been running
    # monotonic: the clock that stands still while the Mac sleeps.
    while not ((running := shell_running()) and agentd_ready()):
        up = (up or time.monotonic()) if running else None
        failure = startup_failure(log_start)
        if not failure and up and time.monotonic() - up > CHECK_SECONDS['agentd health']:
            failure = f'agentd not ready within {CHECK_SECONDS["agentd health"]} s; log {LOGS["agentd"]}'
        if failure:
            print(f'dev console: {failure}', file=sys.stderr, flush=True)
            failed.append(failure)
            server.shutdown()
            return
        time.sleep(0.5)


def run_check(tmp, args):
    began, passed, failure = time.time(), [], None
    if not (CATALOG and Path(CATALOG).is_file()):
        failure = f'character library (no {CATALOG or "library of the release profile"}; pass --catalog)'
    else:
        COMPONENTS['web'].start(str(ROOT))
        COMPONENTS['shell'].start(str(ROOT), args)
        try:
            probes = [('vite', web_listening), ('builds', shell_running), ('agentd health', agentd_ready)]
            if renderer_sources(Path(PARTS['renderer'])):
                ready = {'connected': 'renderer hello', 'empty': 'empty library (no renderer)', 'text': 'text-only character (no renderer)'}
                probes.append(('renderer hello', lambda: ready.get(renderer_link(0)['state'])))
            for name, probe in probes:
                deadline = time.time() + CHECK_SECONDS[name]
                while not (result := probe()):
                    ended = [f'{n} {p}' for n in ('web', 'shell') if (p := COMPONENTS[n].snapshot()['phase']) not in ('preparing', 'gpuHold', 'running')]
                    if ended or time.time() > deadline:
                        failure = f'{name} ({", ".join(ended) or f"not within {CHECK_SECONDS[name]} s"})'
                        break
                    time.sleep(0.5)
                if failure:
                    break
                passed.append(result if isinstance(result, str) else name)
        finally:
            stop_all()
    if failure is None:
        shutil.rmtree(tmp, ignore_errors=True)
        print(f'DEV-CONSOLE-CHECK pass: {", ".join(passed)} in {round(time.time() - began)} s', flush=True)
        return 0
    print(f'DEV-CONSOLE-CHECK fail at {failure}; passed {", ".join(passed) or "nothing"}; logs in {tmp}', flush=True)
    return 1


def take(args, flag):
    if flag not in args:
        return None
    i = args.index(flag)
    if i + 1 == len(args):
        sys.exit(f'dev console: {flag} needs a value')
    value = args[i + 1]
    del args[i:i + 2]
    return value


def main(argv=None):
    global RENDERER_BUILD, PYTHON, CATALOG, SUPPORT_DIR, STATE_DIR, CONFIG, DEV_LIBRARY
    if sys.platform == 'win32':
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    own = list(sys.argv[1:] if argv is None else argv)
    if '--help' in own or '-h' in own:
        print(__doc__)
        sys.exit(0)
    if '--release-renderer' in own:
        own.remove('--release-renderer')
        RENDERER_BUILD = 'release'
    PYTHON, CATALOG = take(own, '--python'), take(own, '--catalog')
    check = '--check' in own
    if check:
        own.remove('--check')
        tmp = Path(tempfile.mkdtemp(prefix='dev-console-check-'))
        SUPPORT_DIR, STATE_DIR, DEV_LIBRARY = tmp / 'support', tmp / 'agentd-state', tmp / 'dev-library'
        CONFIG = SUPPORT_DIR / 'config.json'
        for name, component in COMPONENTS.items():
            component.log = tmp / f'{name}.log'
    defaults = list(SHELL_ARGS)
    if '--attention' in own:
        own.remove('--attention')
        defaults.remove('--no-attention')
    args = defaults + own
    try:
        check_isolated(SUPPORT_DIR, STATE_DIR, args)
    except Refused as e:
        sys.exit(f'dev console: {e}')
    if check:
        CATALOG = CATALOG or dev_catalog()
        sys.exit(run_check(tmp, args))
    # The port first: a second console ends here, before dev_catalog() replaces the library the first one uses.
    # On Windows SO_REUSEADDR would let the second one take the port too.
    http.server.ThreadingHTTPServer.allow_reuse_address = sys.platform != 'win32'
    server = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    server.daemon_threads = True
    CATALOG = CATALOG or dev_catalog()
    RUN.mkdir(parents=True, exist_ok=True)
    # agentd keeps the voice base beside its state dir; an APFS clone of the installed app's saves a 2.6 GB download.
    voice_base = STATE_DIR.parent / 'voice-base'
    ids = json.loads((ROOT / 'protocol/ids.json').read_text(encoding='utf-8'))['dirs']
    installed_base = (Path.home() / ids['agentd_state']).parent / 'voice-base'
    if sys.platform == 'darwin' and not voice_base.exists() and installed_base.is_dir():
        subprocess.run(['cp', '-c', '-R', str(installed_base), str(voice_base)], check=True)
    stop = lambda *_: threading.Thread(target=server.shutdown).start()  # noqa: E731
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f'dev console on http://127.0.0.1:{PORT}/ ; logs in {RUN}', flush=True)
    log_start, failed = size_of(companion_log()), []
    COMPONENTS['web'].start(str(ROOT))
    COMPONENTS['shell'].start(str(ROOT), args)
    threading.Thread(target=watch_startup, args=(server, log_start, failed), daemon=True).start()
    try:
        server.serve_forever()
    finally:
        stop_all()
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    main()
