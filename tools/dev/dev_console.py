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
                      the renderer's hello (none without the renderer's sources), prints one DEV-CONSOLE-CHECK line and
                      stops everything
  --help, -h          prints this and exits
A start that fails before the shell runs and agentd answers (a step, or a config error in the shell's log) prints one
line and exits 1."""
from contextlib import closing
from datetime import datetime
import functools
import http.client
import hashlib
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
import fifo_lock  # noqa: E402
from release import default_profile  # noqa: E402
MAIN = Path(subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                                    text=True, encoding='utf-8').strip()).parent
RUN = MAIN / '.local/cache/dev-console'
DEV_LIBRARY = MAIN / '.local/dev-library'
PORT, AGENTD_PORT, WEB_PORT = 48780, 48790, 5190
# Bytes of a log the console page reads.
LOG_TAIL = 262144
# Rows of agentd's records (RECORDS) the console page reads.
RECORD_ROWS = 1000
# A value in a record line is cut to this many characters.
FIELD_CHARS = 400
# The installed app's agentd (protocol/ids.json `ports.agentd`).
INSTALLED_AGENTD_PORT = 48800
STATE_DIR = RUN / 'agentd-state'
# The shell's support dir, kept across runs: its config.json, logs, state.json and Chromium profile.
SUPPORT_DIR = RUN / 'support'
CONFIG = SUPPORT_DIR / 'config.json'
# The built-in voice engines tools/dev/voice_engine.py stages at each start of the shell.
VOICE_ENGINE = RUN / 'voice-engine'
# Where tools/platform/gpu-lock.sh keeps the gpu lock.
LOCK_DIR = fifo_lock.lock_dir()
# The gate's records in the main checkout's .local that the Gate page reads.
GATE_STATUS = MAIN / '.local/gate-daemon/status.json'
GATE_DAEMON_LOGS = MAIN / '.local/gate-daemon/logs'
LAND_LOGS = MAIN / '.local/gate-logs'
RECEIPTS = MAIN / '.local/gate-receipts'
# The locks tools/platform/fifo_lock.py queues the gate's runs on.
GATE_LOCKS = ('gate', 'win-gate', 'land', 'private-build', 'gpu', 'runner', 'runner-mac', 'runner-win', 'pack')
# Lines of one failure, and failures of one suite, the Gate page shows.
FAILURE_LINES, FAILURE_BLOCKS = 40, 20
# Test runs leave push-to-talk and the observation samplers off, so the helper registers no key and samples nothing.
SHELL_ARGS = ['--no-push-to-talk', '--no-attention']
# 'debug', or 'release' with --release-renderer: the renderer at the app's frame rate, a whole-module recompile per edit.
RENDERER_BUILD = 'debug'
# The renderer's sources, under each renderer checkout; a public checkout has none and runs text-only characters.
RENDERER = 'private/renderer'


def frame_log():
    """The JSONL file agentd records its runners' frames in (AGENTD_FRAME_LOG, character_agent/harness/transport.py)."""
    return STATE_DIR / 'harness-frames.jsonl'


def renderer_sources(checkout):
    return (checkout / RENDERER).is_dir()
# --python when given; --catalog when given, else main() sets dev_catalog().
PYTHON = CATALOG = None
# How long --check waits for each step, in seconds.
CHECK_SECONDS = {'vite': 1800, 'builds': 1800, 'agentd health': 120, 'renderer hello': 120}
CREATE_NEW_PROCESS_GROUP = 0x200
# Hosts a request may name (DNS rebinding).
HOSTS = {f'{h}:{PORT}' for h in ('127.0.0.1', 'localhost')}
ORIGINS = {'http://' + h for h in HOSTS}
# What config.json takes for each key it does not have: packaged.ts's defaults for what the shell may sense and share.
# Without `services` every service is off.
DEFAULTS = {'plugins': {'screen_awareness': False, 'computer_use': False}, 'sense_input_counts': False, 
            'share_page_text': False, 'share_window_text': False, 'share_typed_text': False, 'share_screenshots': False,
            'proactive_speech': False, 'system_notifications': False}
# The checkouts of the parts the shell runs; changing one restarts the shell.
PARTS = {'agentd': str(ROOT), 'renderer': str(ROOT)}


class Refused(Exception):
    """A run that would use the installed app's port or data."""


def installed_dirs(home, platform=sys.platform, env=None):
    if platform == 'win32':
        # app/electron/src/main/platform/index.ts defaultDirs.
        env = os.environ if env is None else env
        roaming = env.get('APPDATA') or ntpath.join(str(home), 'AppData', 'Roaming')
        local = env.get('LOCALAPPDATA') or ntpath.join(str(home), 'AppData', 'Local')
        return [ntpath.join(roaming, 'Agentic Complex'), ntpath.join(local, 'Agentic Complex')]
    ids = json.loads((ROOT / 'protocol/ids.json').read_text(encoding='utf-8'))['dirs']
    return [home / ids['companion_support'], home / ids['agentd_state'], home / ids['web_logs'],
            home / 'Library/Application Support/Agentic Complex']


def inside(path, directory, platform=sys.platform):
    if platform == 'win32':
        path, directory = (ntpath.normcase(ntpath.abspath(str(p))) for p in (path, directory))
        return path == directory or path.startswith(directory.rstrip('\\') + '\\')
    resolved, real = Path(os.path.realpath(path)), Path(os.path.realpath(directory))
    return resolved == real or real in resolved.parents


def check_isolated(support, state, port, args, home=None, platform=sys.platform, env=None):
    """Raises Refused when the shell would use the installed app's agentd port or a directory of its data, or when `args`
    name another config."""
    if port == INSTALLED_AGENTD_PORT:
        raise Refused(f'agentd port {port} is the installed app\'s')
    if '--config' in args:
        raise Refused('the shell arguments may not name --config; the console writes its own')
    for path in (support, state):
        for installed in installed_dirs(home or Path.home(), platform, env):
            if inside(path, installed, platform):
                raise Refused(f'{path} is in the installed app\'s {installed}')


def release_catalog():
    """The release character library the release profile names, its `.local` path in the main checkout; None when it
    names none (the public profile)."""
    relative = json.loads(default_profile(ROOT).read_text(encoding='utf-8'))['character_catalog']
    return str(MAIN / relative) if relative is not None else None


def dev_catalog(platform=sys.platform):
    """current.json of the console's own copy of the release library in DEV_LIBRARY, which takes the console's imports so
    the release library stays at the profile's pin; copied again, its imports dropped, when the release current.json
    changes. An empty library when the profile names none; None when the library it names is missing."""
    named = release_catalog()
    release = Path(named) if named is not None else None
    if release is not None and not release.is_file():
        return None
    pin = hashlib.sha256(release.read_bytes()).hexdigest() if release is not None else 'empty'
    stamp = DEV_LIBRARY / '.release-sha256'
    if not (stamp.is_file() and stamp.read_text(encoding='utf-8') == pin):
        shutil.rmtree(DEV_LIBRARY, ignore_errors=True)
        if release is None:
            subprocess.run([agentd_python(platform), '-I', str(ROOT / 'agent/agentd/character_tool.py'), 'compose',
                            '--output', str(DEV_LIBRARY)], check=True, capture_output=True)
        else:
            if platform == 'darwin':
                subprocess.run(['cp', '-c', '-R', release.parent, DEV_LIBRARY], check=True)
            else:
                shutil.copytree(release.parent, DEV_LIBRARY)
            # The release library keeps only package files; the voice engine opens its files by path.
            subprocess.run([agentd_python(platform), '-I', str(ROOT / 'agent/agentd/character_tool.py'), 'unpacked',
                            '--library', str(DEV_LIBRARY), 'on'], check=True, capture_output=True)
        stamp.write_text(pin, encoding='utf-8')
    return str(DEV_LIBRARY / 'current.json')


def worktrees():
    """[{path, branch, head}] of every checkout of this repository."""
    # From this checkout: MAIN is no repository when the common dir is a bare one, as on the build host.
    out = subprocess.check_output(['git', '-C', str(ROOT), 'worktree', 'list', '--porcelain'], text=True, encoding='utf-8')
    trees = []
    for block in out.strip().split('\n\n'):
        fields = dict(line.split(' ', 1) if ' ' in line else (line, '') for line in block.splitlines())
        if 'worktree' in fields and 'prunable' not in fields:
            trees.append({'path': fields['worktree'], 'head': fields.get('HEAD', '')[:12],
                          'branch': fields.get('branch', 'detached').removeprefix('refs/heads/')})
    return trees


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
    """config.json for the shell (app/electron/src/common/config.ts): `existing`'s settings, the managed keys recomputed."""
    if platform == 'win32':
        # run.bat's only build.
        host = renderer / RENDERER / 'windows/build'
        executable = host / 'efw.exe'
    else:
        host = renderer / RENDERER / 'host/.build' / RENDERER_BUILD
        executable = host / 'metal-avatar-host'
    config = {**DEFAULTS, **(existing or {}),
              'agentd_dir': str(agentd / 'agent/agentd'), 'python': agentd_python(platform),
              'agentd_port': AGENTD_PORT, 'support_dir': str(SUPPORT_DIR), 'agentd_state_dir': str(STATE_DIR),
              'character_catalog': CATALOG, 'avatar_app': str(host),
              'avatar_executable': str(executable)}
    if not renderer_sources(renderer):
        config.pop('avatar_app'); config.pop('avatar_executable')
    server = VOICE_ENGINE / 'bin' / ('gsv_server.exe' if platform == 'win32' else 'gsv_server')
    if server.is_file():
        config.update(gsv_server=str(server), gsv_sidecar_script=str(VOICE_ENGINE / 'text-frontend/tools/text_sidecar.py'))
    else:
        config.pop('gsv_server', None); config.pop('gsv_sidecar_script', None)
    breeze = VOICE_ENGINE / 'breeze' / ('breeze-server.exe' if platform == 'win32' else 'breeze-server')
    if breeze.is_file():
        config['breeze_server'] = str(breeze)
    else:
        config.pop('breeze_server', None)
    return config


def write_config(agentd, renderer, platform=sys.platform):
    check_isolated(SUPPORT_DIR, STATE_DIR, AGENTD_PORT, [])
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
    rest = [electron, '--config', CONFIG, '--dev-web-server', f'http://127.0.0.1:{WEB_PORT}', *args]
    if platform == 'win32':
        # Windows has no gpu lock.
        return [electron / 'node_modules/electron/dist/electron.exe', *rest]
    # --yield: a gate or probe run that queues for the gpu stops the shell until it is done.
    return [ROOT / 'tools/platform/gpu-lock.sh', '--yield', f'devconsole:{checkout.name}', electron / 'node_modules/.bin/electron',
            *rest]


def group_kwargs(platform=sys.platform):
    """Popen kwargs that start a child in its own group; on Windows that also keeps the console's Ctrl-C from it, so the
    console stops the children in order."""
    return {'creationflags': CREATE_NEW_PROCESS_GROUP} if platform == 'win32' else {'start_new_session': True}


def wait_for_web():
    """Until vite listens, so the shell's first pages do not come up as the unreachable error."""
    deadline = time.time() + 60
    while True:
        try:
            socket.create_connection(('127.0.0.1', WEB_PORT), timeout=1).close()
            return
        except OSError:
            if time.time() > deadline:
                raise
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
        # companion.log's size at the shell's last start: renderer_link reads only what this run logged.
        self.mark = 0
        self.lock = threading.Lock()

    def snapshot(self):
        with self.lock:
            phase = self.phase
            if (self.name == 'shell' and phase in ('preparing', 'running') and self.proc and self.proc.poll() is None
                    and (gpu := fifo_lock.holders('gpu', LOCK_DIR))
                    and not any(h['label'].startswith('devconsole:') for h in gpu)):
                phase = 'gpuHold'
            return {'name': self.name, 'phase': phase, 'checkout': self.checkout, 'started': self.started, 'args': self.args,
                    'built': self.built, 'pid': self.proc.pid if self.proc and self.proc.poll() is None else None}

    def start(self, checkout, args=None):
        self.stop()
        heads = {t['path']: t['head'] for t in worktrees()}
        companion = SUPPORT_DIR / 'logs/companion.log'
        with self.lock:
            self.generation += 1
            self.checkout, self.phase, self.started = checkout, 'preparing', time.time()
            self.built = {self.name: heads.get(checkout)}
            if self.name == 'shell':
                self.built.update({part: heads.get(path) for part, path in PARTS.items()})
                self.mark = companion.stat().st_size if companion.exists() else 0
            if args is not None:
                self.args = list(args)
            generation = self.generation
        threading.Thread(target=self._run, args=(generation, Path(checkout)), daemon=True).start()

    def _spawn(self, generation, command, **kw):
        """Starts `command` in its own process group with output in the log; None when stopped meanwhile."""
        with self.lock:
            if generation != self.generation:
                return None
            with self.log.open('ab') as log:
                log.write(f'\n$ {" ".join(map(str, command))}\n'.encode())
                log.flush()
                self.proc = subprocess.Popen([str(c) for c in command], stdout=log, stderr=subprocess.STDOUT,
                                             stdin=subprocess.DEVNULL, **group_kwargs(), **kw)
            return self.proc

    def _run(self, generation, checkout):
        try:
            for command, kw, mode in self.steps(checkout):
                if mode == 'call':
                    command()
                    continue
                proc = self._spawn(generation, command, **kw)
                if proc is None:
                    return
                if mode == 'wait' and proc.wait() != 0:
                    return self._finish(generation, f'failed(exit {proc.returncode})')
                if mode == 'run':
                    with self.lock:
                        if generation == self.generation:
                            self.phase = 'running'
                    proc.wait()
                    return self._finish(generation, 'stopped' if proc.returncode in (0, -signal.SIGTERM) else f'failed(exit {proc.returncode})')
        except (OSError, ValueError, KeyError, Refused) as e:
            self._finish(generation, f'failed({e})')

    def _finish(self, generation, phase):
        with self.lock:
            if generation == self.generation:
                self.phase = phase

    def steps(self, checkout, platform=sys.platform):
        """[(command, Popen kwargs, 'wait' | 'run')] or [(callable, {}, 'call')]: preparation, then the long-running process."""
        npm, npx = ('npm.cmd', 'npx.cmd') if platform == 'win32' else ('npm', 'npx')
        if self.name == 'web':
            web = checkout / 'web'
            steps = []
            if not (web / 'node_modules').exists():
                steps.append(([npm, 'ci', '--ignore-scripts', '--prefer-offline'], {'cwd': web}, 'wait'))
            env = {**os.environ, 'EF_DEV_HMR_PORT': str(WEB_PORT)}
            return steps + [([npx, 'vite', '--host', '127.0.0.1', '--port', WEB_PORT, '--strictPort'], {'cwd': web, 'env': env}, 'run')]
        electron, agentd, renderer = checkout / 'app/electron', Path(PARTS['agentd']), Path(PARTS['renderer'])
        steps = []
        if not (electron / 'node_modules').exists():
            steps.append(([npm, 'ci', '--ignore-scripts', '--prefer-offline'], {'cwd': electron}, 'wait'))
        # The gate's `npm ci --ignore-scripts` leaves the Electron runtime out.
        if not (electron / 'node_modules/electron/dist').exists():
            steps.append((['node', electron / 'node_modules/electron/install.js'], {'cwd': electron}, 'wait'))
        if platform == 'win32':
            builds = [
                # Into <checkout>\.local\build\helper-windows, where helperExecutable looks in a repo launch.
                (['cmd', '/d', '/c', 'build.bat'], {'cwd': checkout / 'app/helpers/windows'}, 'wait'),
                # It rebuilds everything each time; there is no release build.
                (['cmd', '/d', '/c', 'run.bat'], {'cwd': renderer / RENDERER / 'windows'}, 'wait'),
            ]
        else:
            builds = [
                # Where helperExecutable looks in a repo launch.
                (['swift', 'build', '-c', 'release', '--package-path', checkout / 'app/helpers/mac'], {}, 'wait'),
                # The host package links these two prebuilt static libraries; swift build does not make them.
                (['bash', renderer / RENDERER / 'core/build.sh'], {}, 'wait'),
                (['bash', renderer / RENDERER / 'common/build.sh'], {}, 'wait'),
                # Debug by default: release compiles MetalAvatarHost as one whole module, so any edit recompiles all of it.
                (['swift', 'build', *(['-c', 'release'] if RENDERER_BUILD == 'release' else []),
                  '--package-path', renderer / RENDERER / 'host', '--product', 'metal-avatar-host'], {}, 'wait'),
            ]
        env = {**os.environ, 'AGENTD_FRAME_LOG': str(frame_log())}
        if not renderer_sources(renderer):
            builds = builds[:1]
        return steps + [
            ([npm, 'run', 'build'], {'cwd': electron}, 'wait'),
            *builds,
            ([sys.executable, '-I', checkout / 'tools/dev/voice_engine.py', VOICE_ENGINE], {}, 'wait'),
            (lambda: write_config(agentd, renderer, platform), {}, 'call'),
            (wait_for_web, {}, 'call'),
            (shell_command(checkout, self.args, platform), {'env': env}, 'run'),
        ]

    def stop(self, platform=sys.platform):
        with self.lock:
            self.generation += 1
            proc, self.proc = self.proc, None
            shell = self.name == 'shell' and self.phase == 'running'
            self.phase = 'stopped'
        if proc and proc.poll() is None and platform == 'win32':
            # No signals or process groups: the whole tree at once, so the shell does not stop its children in order.
            subprocess.run(['taskkill', '/T', '/F', '/PID', str(proc.pid)], capture_output=True)
            proc.wait()
        elif proc and proc.poll() is None:
            try:
                # Only the Electron launcher handles an ordered quit. The shell's process is fifo_lock.py (or the launcher
                # itself under an outer gpu lock): it passes SIGTERM to the launcher, starts nothing after it, and kills
                # what the launcher leaves in its group.
                if shell:
                    os.kill(proc.pid, signal.SIGTERM)
                else:
                    os.killpg(proc.pid, signal.SIGTERM)
                # Past fifo_lock's own deadline: killed sooner, it would leave the launcher's group running.
                proc.wait(timeout=fifo_lock.STOP_S + 2 * fifo_lock.POLL_S)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                pass
            # What is left of the group.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()


COMPONENTS = {name: Component(name) for name in ('web', 'shell')}
LOGS = {'web': RUN / 'web.log', 'shell': RUN / 'shell.log', 'companion': SUPPORT_DIR / 'logs/companion.log',
        'agentd': SUPPORT_DIR / 'logs/agentd.log', 'renderer': SUPPORT_DIR / 'logs/avatar.log', 'helper': SUPPORT_DIR / 'logs/helper.log'}


def read_only(path):
    """A connection that cannot write: agentd keeps its databases in WAL mode, where a reader blocks no writer."""
    return sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=1)


def fields(values):
    """`k=v …` of a dict, nested values as compact JSON, whitespace collapsed, each value cut to FIELD_CHARS."""
    out = []
    for key, value in values.items():
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(',', ':'))
        text = ' '.join(text.split())
        out.append(f'{key}={text[:FIELD_CHARS] + "…" if len(text) > FIELD_CHARS else text}')
    return ' '.join(out)


def trace_lines():
    """agentd's trace events (agentd.sqlite `trace_events`), oldest first, one line each: time, kind, status unless ok,
    trace id prefix, turn id (a character run's `run_id`), then the event's attrs, duration and text. The behavior tick, logged every few seconds, is left out."""
    path = STATE_DIR / 'agentd.sqlite'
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
    """The character runs (character-agent/runs.sqlite): each run's events (backend, model, timings, outcome) and items
    (assistant text, tool calls), oldest first."""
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
# Bytes at the end of the frame log the page reads: an init frame with its tool definitions runs to 100 KB.
FRAME_TAIL = 4 * 1024 * 1024


def frame_lines():
    """The runners' frames agentd recorded (frame_log()), oldest first: a line with the time, → for agentd to the runner
    or ← back, the harness, runner pid, frame type and short values; then each long value as an indented block."""
    path = frame_log()
    if not path.exists():
        return []
    with path.open('rb') as f:
        size = f.seek(0, os.SEEK_END)
        f.seek(max(0, size - FRAME_TAIL))
        data = f.read()
    if size > FRAME_TAIL:
        data = data.partition(b'\n')[2]
    # agentd may be appending the last line.
    data = data[:data.rfind(b'\n') + 1]
    lines = []
    for raw in data.decode('utf-8', errors='replace').splitlines()[-RECORD_ROWS:]:
        record = json.loads(raw)
        frame = {k: v for k, v in record['frame'].items() if k not in ('v', 'seq')}
        head = [record['at'], '→' if record['dir'] == 'out' else '←', record['backend'], f'pid={record["pid"]}',
                str(frame.pop('type', '?')), *([f'run={frame.pop("run_id")}'] if 'run_id' in frame else [])]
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
                lines.append(f'    │ … {len(block) - FRAME_BLOCK_LINES} more lines in {path}')
    return lines


# agentd's records the console page shows beside the logs: {name: (lines function, the file it reads)}.
RECORDS = {'trace': (trace_lines, lambda: STATE_DIR / 'agentd.sqlite'),
           'runs': (run_lines, lambda: STATE_DIR / 'character-agent/runs.sqlite'),
           'frames': (frame_lines, frame_log)}


def stop_all():
    """The shell first: its pages and the renderer's link go before vite does."""
    for name in ('shell', 'web'):
        COMPONENTS[name].stop()


# The first line of one failure in the formats the gate's suite logs use: unittest, node:test TAP, Playwright, vitest.
FAILURE_START = re.compile(r'(?:FAIL|ERROR): |\s*not ok |\s+\d+\) \[| FAIL  ')
# What ends a failure when no other one follows: unittest's count, TAP's closing line, Playwright's and vitest's totals.
FAILURE_END = re.compile(r'Ran \d+ tests? |={20,}$|  \.\.\.$|\s+\d+ (?:failed|passed|flaky|skipped)\b|⎯| Test Files ')
LAND_RUN = re.compile(r'== run (\d+): (\w+) on main (\w+)')


def failure_blocks(text):
    """The lines of each failure in a suite log, each cut to FAILURE_LINES."""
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
    """The failing parts of a suite's log; for a directory of module logs, each log that has some, under its name. A log
    with no failure line gives its last FAILURE_LINES lines."""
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
    """[{sha, subject}] of the commits sha has and base has not, newest first; empty when git does not know them."""
    out = subprocess.run(['git', '-C', str(MAIN), 'log', '--format=%h %s', f'{base}..{sha}'], capture_output=True, text=True,
                         encoding='utf-8').stdout
    return [dict(zip(('sha', 'subject'), line.split(' ', 1))) for line in out.splitlines()]


def gate_suites(receipt, logs):
    """The suites of a gate receipt; each suite's log is its `log` under `logs`, None where the run kept no logs."""
    return [{'id': s['id'], 'status': s['status'], 'seconds': s['seconds'], 'tests': s['tests'], 'failures': s['failures'],
             'cached': bool(s['cached']), 'lines': s['lines'], 'log': str(logs / s['log']) if logs and s['log'] else None}
            for s in (read_json(receipt) or {}).get('suites', [])]


def land_batch():
    """The newest log of land.py with a batch run in it, as its gate runs; None without one. A run without a result is
    still running."""
    logs = [p for p in sorted(LAND_LOGS.glob('land-*.log'), key=lambda p: p.stat().st_mtime)
            if any(LAND_RUN.fullmatch(line) for line in p.read_text(encoding='utf-8', errors='replace').splitlines())]
    if not logs:
        return None
    runs = []
    for line in logs[-1].read_text(encoding='utf-8', errors='replace').splitlines():
        if head := LAND_RUN.fullmatch(line):
            runs.append({'n': int(head[1]), 'sha': head[2], 'main': head[3], 'result': None, 'logs': None, 'receipt': None})
        elif runs and line.startswith('logs: '):
            runs[-1]['logs'] = Path(line.removeprefix('logs: '))
        elif runs and line.startswith('receipt: '):
            runs[-1]['receipt'] = Path(line.removeprefix('receipt: '))
        elif runs and line in ('GATE PASS', 'GATE FAIL'):
            runs[-1]['result'] = line.removeprefix('GATE ')
    return {'log': str(logs[-1]), 'updated': logs[-1].stat().st_mtime, 'runs': [
        {'n': r['n'], 'sha': r['sha'], 'main': r['main'], 'result': r['result'], 'commits': commits_since(r['main'], r['sha']),
         # The receipt's directory is the main checkout's: the batch worktree links it.
         'suites': gate_suites(RECEIPTS / r['receipt'].parent.name / r['receipt'].name, r['logs']) if r['receipt'] else []}
        for r in runs]}


def gate_state():
    """Everything the Gate page shows: main, the gate daemon's verdicts, the locks, the land batch and the daemon's runs."""
    status = read_json(GATE_STATUS) or {}
    locks = []
    for name in GATE_LOCKS:
        tickets = fifo_lock.queue(name, LOCK_DIR)
        holders = [{'label': t['label'], 'since': t['since'], 'pid': t['pid']} for t in tickets if t['holding']]
        locks.append({'name': name, 'holders': holders, 'waiting': len(tickets) - len(holders)})
    sha, _, subject = subprocess.run(['git', '-C', str(MAIN), 'log', '-1', '--format=%H %s', 'main'], capture_output=True,
                                     text=True, encoding='utf-8').stdout.strip().partition(' ')
    daemon_runs = [{'key': key, 'sha': status[key]['sha'], 'result': status[key].get('result', 'FAIL'),
                    'suites': gate_suites(Path(status[key]['receipt']), Path(status[key]['receipt']).parent)}
                   for key in ('last', 'last_red') if (status.get(key) or {}).get('receipt')]
    keys = ('current', 'current_mac', 'current_win', 'verified', 'mac_verified', 'win_verified', 'last', 'last_mac', 'last_win')
    return {'main': {'sha': sha, 'subject': subject}, 'daemon': {k: status[k] for k in keys if k in status},
            'flaky': status.get('flaky', [])[-5:], 'locks': locks, 'land': land_batch(), 'daemon_runs': daemon_runs}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def _json(self, status, value):
        data = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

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
            data = (Path(__file__).parent / 'console.html').read_bytes()
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif path == '/api/state':
            owner = ', '.join(h['label'] for h in fifo_lock.holders('gpu', LOCK_DIR)) or None
            components = {n: c.snapshot() for n, c in COMPONENTS.items()}
            running, renderer = components['shell']['phase'] == 'running', renderer_sources(Path(PARTS['renderer']))
            self._json(200, {'worktrees': worktrees(), 'components': components, 'parts': PARTS, 'gpu_lock': owner,
                             'config': str(CONFIG), 'catalog': CATALOG, 'renderer_build': RENDERER_BUILD,
                             'ports': {'console': PORT, 'web': WEB_PORT, 'agentd': AGENTD_PORT},
                             'logs': {**{n: str(p) for n, p in LOGS.items()}, **{n: str(f()) for n, (_, f) in RECORDS.items()}},
                             'has_renderer': renderer,
                             'agentd': agentd_health() if running else None,
                             'renderer': renderer_link(COMPONENTS['shell'].mark) if running and renderer else None})
        elif path == '/api/log' and (name := query.removeprefix('component=')) in {**LOGS, **RECORDS}:
            if name in RECORDS:
                try:
                    data = '\n'.join(RECORDS[name][0]()).encode()
                except sqlite3.Error as e:
                    data = f'cannot read {RECORDS[name][1]()}: {e}'.encode()
            else:
                log = LOGS[name]
                data = log.read_bytes() if log.exists() else b''
                if len(data) > LOG_TAIL:
                    # From the first whole line.
                    data = data[-LOG_TAIL:].partition(b'\n')[2]
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif path == '/api/gate':
            self._json(200, gate_state())
        elif path == '/api/gate/failure':
            log = Path(urllib.parse.parse_qs(query).get('log', [''])[0])
            if not gate_log_allowed(log):
                return self._json(403, {'error': 'forbidden_path'})
            if not log.exists():
                return self._json(404, {'error': 'log_gone'})
            data = failure_excerpt(log).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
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
                check_isolated(SUPPORT_DIR, STATE_DIR, AGENTD_PORT, args or [])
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
    except (OSError, ValueError):
        return None
    finally:
        connection.close()


def agentd_ready():
    return (agentd_health() or {}).get('status') == 'ok'


def renderer_link(start):
    """{'state': 'connected' | 'connecting' | 'disconnected' | 'waiting', 'character': id or None} from the last HOSTLINK
    hello, connect or disconnect line companion.log has past byte `start` (within its last LOG_TAIL bytes)."""
    log = SUPPORT_DIR / 'logs/companion.log'
    lines = []
    if log.exists():
        with log.open('rb') as f:
            f.seek(max(start, log.stat().st_size - LOG_TAIL))
            lines = f.read().decode('utf-8', errors='replace').splitlines()
    for line in reversed(lines):
        if 'HOSTLINK hello character=' in line:
            return {'state': 'connected', 'character': line.split('character=', 1)[1].split()[0]}
        if 'HOSTLINK avatar disconnected' in line:
            return {'state': 'disconnected', 'character': None}
        if 'HOSTLINK avatar connected' in line:
            return {'state': 'connecting', 'character': None}
    return {'state': 'waiting', 'character': None}


def renderer_hello():
    log = SUPPORT_DIR / 'logs/companion.log'
    return log.exists() and 'HOSTLINK hello character=' in log.read_text(encoding='utf-8', errors='replace')


def startup_failure(log_start):
    """Why the start failed: a component that ended in failure, or a config error the shell logged past byte `log_start`
    of companion.log; None while neither."""
    for name, component in COMPONENTS.items():
        if (phase := component.snapshot()['phase']).startswith('failed'):
            return f'{name} {phase}; log {component.log}'
    log = SUPPORT_DIR / 'logs/companion.log'
    if log.exists():
        with log.open('rb') as f:
            f.seek(log_start)
            for line in f.read().decode('utf-8', errors='replace').splitlines():
                if 'ERROR config' in line:
                    return f'shell config: {line.strip()}; log {log}'
    return None


def watch_startup(server, log_start, failed):
    """Until the shell runs and agentd answers: on a failure, prints it, notes it in `failed` and stops `server`."""
    while not (shell_running() and agentd_ready()):
        if failure := startup_failure(log_start):
            print(f'dev console: {failure}', file=sys.stderr, flush=True)
            failed.append(failure)
            server.shutdown()
            return
        time.sleep(0.5)


def run_check(tmp, args):
    """--check: starts web and the shell, waits for each step in turn, stops everything, then prints the one result line
    (`tmp` removed on a pass, else named in it); the exit code."""
    began, passed, failure = time.time(), [], None
    if not (CATALOG and Path(CATALOG).is_file()):
        failure = f'character library (no {CATALOG or release_catalog()}; pass --catalog)'
    else:
        COMPONENTS['web'].start(str(ROOT))
        COMPONENTS['shell'].start(str(ROOT), args)
        try:
            probes = [('vite', web_listening), ('builds', shell_running), ('agentd health', agentd_ready)]
            if renderer_sources(Path(PARTS['renderer'])):
                probes.append(('renderer hello', renderer_hello))
            for name, probe in probes:
                deadline = time.time() + CHECK_SECONDS[name]
                while failure is None and not probe():
                    ended = [f'{n} {p}' for n, c in COMPONENTS.items() if (p := c.snapshot()['phase']) not in ('preparing', 'gpuHold', 'running')]
                    if ended or time.time() > deadline:
                        failure = f'{name} ({", ".join(ended) or f"not within {CHECK_SECONDS[name]} s"})'
                    time.sleep(0.5)
                if failure:
                    break
                passed.append(name)
        finally:
            stop_all()
    if failure is None:
        shutil.rmtree(tmp, ignore_errors=True)
        print(f'DEV-CONSOLE-CHECK pass: {", ".join(passed)} in {round(time.time() - began)} s', flush=True)
        return 0
    print(f'DEV-CONSOLE-CHECK fail at {failure}; passed {", ".join(passed) or "nothing"}; logs in {tmp}', flush=True)
    return 1


def take(args, flag):
    """The value after `flag`, both removed from `args`; None when `flag` is not there."""
    if flag not in args:
        return None
    i = args.index(flag)
    if i + 1 == len(args):
        sys.exit(f'dev console: {flag} needs a value')
    value = args[i + 1]
    del args[i:i + 2]
    return value


def main(argv=None):
    global RENDERER_BUILD, PYTHON, CATALOG, SUPPORT_DIR, STATE_DIR, CONFIG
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
        SUPPORT_DIR, STATE_DIR = tmp / 'support', tmp / 'agentd-state'
        CONFIG = SUPPORT_DIR / 'config.json'
        for name, component in COMPONENTS.items():
            component.log = tmp / f'{name}.log'
    defaults = list(SHELL_ARGS)
    if '--attention' in own:
        own.remove('--attention')
        defaults.remove('--no-attention')
    args = defaults + own
    try:
        check_isolated(SUPPORT_DIR, STATE_DIR, AGENTD_PORT, args)
    except Refused as e:
        sys.exit(f'dev console: {e}')
    CATALOG = CATALOG or dev_catalog()
    if check:
        sys.exit(run_check(tmp, args))
    RUN.mkdir(parents=True, exist_ok=True)
    # agentd keeps the voice base beside its state dir (agentd infra/paths.py local_support_dir): an APFS clone of the
    # installed app's shares its 2.6 GB instead of downloading it again.
    voice_base = STATE_DIR.parent / 'voice-base'
    ids = json.loads((ROOT / 'protocol/ids.json').read_text(encoding='utf-8'))['dirs']
    installed_base = (Path.home() / ids['agentd_state']).parent / 'voice-base'
    if sys.platform == 'darwin' and not voice_base.exists() and installed_base.is_dir():
        subprocess.run(['cp', '-c', '-R', str(installed_base), str(voice_base)], check=True)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    server.daemon_threads = True
    stop = lambda *_: threading.Thread(target=server.shutdown).start()  # noqa: E731
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f'dev console on http://127.0.0.1:{PORT}/ ; logs in {RUN}', flush=True)
    companion_log = SUPPORT_DIR / 'logs/companion.log'
    log_start, failed = companion_log.stat().st_size if companion_log.exists() else 0, []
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
