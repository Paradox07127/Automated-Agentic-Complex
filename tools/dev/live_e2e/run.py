"""A real end-to-end run of screen collaboration: the dev console's shell, agentd and renderer, the realtime model the
`live_provider` setting names (Mini here), a target window this tool builds, requests typed into the real bar, and the
results read back from the logs, agentd's journal and the target's accessibility tree. See README.md.

Usage: python3 -I tools/dev/live_e2e/run.py --scenario <name>|all --repeats N --out DIR [--work DIR]
Run it under the gpu lock (tools/platform/gpu-lock.sh), on a desktop session; it starts and stops the dev console itself.
On Windows winrun.py runs it in the build host's console session with --support DIR [--wait-for-key S].
"""
import argparse
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / 'tools/platform'))
import cdp  # noqa: E402
import evidence  # noqa: E402
import fifo_lock  # noqa: E402
import windows  # noqa: E402

MAIN = Path(subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                                    text=True, encoding='utf-8').strip()).parent
# The dev console's own directories (tools/dev/dev_console.py RUN, SUPPORT_DIR, STATE_DIR).
RUN = MAIN / '.local/cache/dev-console'
SUPPORT, STATE = RUN / 'support', RUN / 'agentd-state'
CONFIG, BLACKLIST = SUPPORT / 'config.json', STATE / 'blacklist.json'
LOGS = {'agentd': SUPPORT / 'logs/agentd.log', 'shell': SUPPORT / 'logs/companion.log', 'electron': RUN / 'shell.log'}
CONSOLE_PORT, AGENTD_PORT, DEBUG_PORT = 48780, 48790, 48797
INSTALLED_AGENTD_PORT = 48800
MODEL = 'gpt-realtime-2.1-mini'
FIXTURE_BUNDLE, FIXTURE_TITLE, STEPS = 'local.live-e2e.fixture', 'Live E2E Fixture', 12
# Seconds after the desktop panels start that the shell opens the wheel (its --open-desktop-command test switch).
RING_AFTER = 20
BUDGET = 60
# Model requests a scenario's repeat may take at most, checked against what is left of BUDGET before it starts.
COST = {'open': 0, 'ask': 3, 'act-one': 4, 'act-many': 24, 'stop': 10, 'ask-while-acting': 24, 'yield': 24,
        'dormant-wake': 4}
SCENARIOS = list(COST)
PROMPTS = {'ask': '这个窗口里有几个按钮？', 'act-one': '点击 Next', 'act-many': f'一直点击 Next，直到显示 Step {STEPS} of {STEPS}',
           'stop': '等等', 'ask-while-acting': '现在到第几步了？', 'wake': '现在显示第几步？'}
# Seconds a request's playback receipt may come after the bar showed its reply, while agentd may voice replies.
PLAYBACK_WAIT = 10
LABELS = json.loads((ROOT / 'protocol/i18n/zh-Hans/appMain.json').read_text(encoding='utf-8'))
BAR, ENTRY = LABELS['collaboration'], LABELS['liveEntry']
# The bar's fixed texts that end a request: the others show it still at work (collaboration.ts notify), as does free
# text without the reply style (an announcement).
RESULTS = set(BAR.values()) - {BAR[k] for k in ('sending', 'sent', 'acting', 'connecting', 'yielding')}
NAMES = {
    'pick_to_bar_ms': '选「协作」→ 协作栏窗口出现 ms', 'pick_to_bar_ready_ms': '→ 协作栏文字就绪 ms',
    'pick_to_session_on_ms': '→ agentd 会话开启 ms', 'consent_dialog': '弹出首次说明', 'input_focused': '输入框获得焦点',
    'bar_window_focused': '协作栏窗口为键盘焦点', 'fixture_front': '目标窗口仍在前台', 'wheel_keys': '轮盘按键生效',
    'enter_to_accepted_ms': '回车 → 已受理 ms', 'enter_to_first_text_ms': '回车 → 第一句可见文字 ms',
    'enter_to_first_audio_ms': '回车 → 开始出声 ms', 'answer_matches': '答案与窗口一致', 'submit_to_first_frame': '提交 → 首帧 ms',
    'request_to_first_token': '提交 → 首 token ms', 'enter_to_announce_ms': '回车 → 宣布行 ms',
    'submit_to_first_action': '提交 → 首次派发 ms', 'enter_to_first_press_ms': '回车 → 目标收到点击 ms',
    'submit_to_verified': '提交 → 核实 ms', 'enter_to_result_ms': '回车 → 结果行 ms', 'step_after': '读回步数',
    'review_shown': '出现确认卡', 'presses': '目标收到点击', 'steps_verified': '核实步数', 'progress_lines': '进度行数',
    'progress_lines_shown': '栏里出现的进度行', 'total_ms': '总用时 ms', 'malformed_lines': '模型坏行',
    'ignored_lines': '忽略行', 'unknown_results': '结果未知', 'enter_to_last_press_ms': '「等等」回车 → 最后一次点击 ms',
    'presses_after_stop': '「等等」后点击数', 'presses_after_settle': '停稳后又点击', 'session_on_after': '会话仍开着',
    'idle_to_dormant_s': '空闲 → 待命 s', 'dormant_logged': '记了待命', 'frames_while_dormant': '待命时收到帧',
    'stream_starts_while_dormant': '待命时开流次数', 'key_to_awake_ms': '按键 → 醒来 ms', 'key_to_accepted_ms': '按键 → 请求受理 ms',
    'woke_by_key': '按键唤醒', 'poke_to_resume_ms': '用户点击 → 她恢复点击 ms', 'presses_while_yielding': '让开期间点击数',
    'extra_presses': '多点次数', 'route_by': '去向由谁定', 'route_ms': '去向耗时 ms', 'send_to_first_token': '发出请求 → 首 token ms',
    'submit_to_playback': '提交 → 开始播放 ms', 'presses_after_ask': '提问后点击数',
    'ask_to_last_press_ms': '提问回车 → 最后一次点击 ms', 'ask_to_answer_ms': '提问回车 → 栏里出现回答 ms',
    'answer_after_acting': '回答在操作结束之后', 'not_interrupted': '操作没被打断',
    'requests': '模型请求', 'input_tokens': '输入 token', 'output_tokens': '输出 token', 'image_tokens': '图像 token',
}


def log(message):
    print(f'{time.strftime("%H:%M:%S")} {message}', flush=True)


class NotRun(Exception):
    """A scenario that cannot be driven honestly; its message says why and what a person would do instead."""


def http_json(port, method, path, body=None, token=None, timeout=5):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
    try:
        headers = {'Content-Type': 'application/json'}
        if token:
            headers['Authorization'] = f'Bearer {token}'
        connection.request(method, path, body=json.dumps(body).encode('utf-8') if body is not None else None, headers=headers)
        response = connection.getresponse()
        return response.status, json.loads(response.read().decode('utf-8') or 'null')
    except (OSError, ValueError):
        return 0, None
    finally:
        connection.close()


def listening(port):
    import socket
    try:
        socket.create_connection(('127.0.0.1', port), timeout=1).close()
        return True
    except OSError:
        return False


def wait(test, seconds, step=0.1):
    """test()'s first truthy value within `seconds`; None when there is none."""
    deadline = time.time() + seconds
    while True:
        value = test()
        if value:
            return value
        if time.time() > deadline:
            return None
        time.sleep(step)


def tree_pids(root):
    """root and its descendants."""
    rows = subprocess.run(['ps', '-axo', 'pid=,ppid='], capture_output=True, text=True, encoding='utf-8').stdout.split('\n')
    children = {}
    for row in rows:
        parts = row.split()
        if len(parts) == 2:
            children.setdefault(int(parts[1]), []).append(int(parts[0]))
    found, todo = [], [root]
    while todo:
        pid = todo.pop()
        found.append(pid)
        todo += children.get(pid, [])
    return found


def command_of(pid):
    return subprocess.run(['ps', '-o', 'command=', '-p', str(pid)], capture_output=True, text=True, encoding='utf-8').stdout.strip()


class Harness:
    def __init__(self, out, work):
        self.out, self.work = out, work
        self.build_dir = work / 'build'
        self.backup = work / 'backup'
        self.ledger_path = work / 'ledger.jsonl'
        self.console = self.fixture = self.bar = None
        self.pages = {}
        self.marks = {}
        self.totals = {}
        self.problems = []
        self.session_usage = None
        # agentd's mouth_voice block of /diag/state, read when a session opens.
        self.speech = None
        self.notes = []
        # What happened in the bar during the current repeat that its notes must show: cards answered, input that missed.
        self.events = []
        self.config_path, self.blacklist_path, self.state, self.logs = CONFIG, BLACKLIST, STATE, LOGS

    # ---- setup

    def build(self):
        self.build_dir.mkdir(parents=True, exist_ok=True)
        app = self.build_dir / 'LiveE2EFixture.app/Contents'
        (app / 'MacOS').mkdir(parents=True, exist_ok=True)
        (app / 'Info.plist').write_text(
            '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
            '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>'
            f'<key>CFBundleIdentifier</key><string>{FIXTURE_BUNDLE}</string><key>CFBundleName</key><string>{FIXTURE_TITLE}</string>'
            '<key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string>'
            '<key>LSUIElement</key><true/></dict></plist>\n', encoding='utf-8')
        for source, target in (('fixture.swift', app / 'MacOS/fixture'), ('ax.swift', self.build_dir / 'ax')):
            subprocess.run(['swiftc', '-O', '-o', str(target), str(HERE / 'fixture' / source)], check=True)
        self.fixture_exe = app / 'MacOS/fixture'
        if not self.ax('trusted').get('trusted'):
            raise NotRun('这个进程没有辅助功能权限，无法独立读回目标窗口；需要在系统设置里给运行它的终端开辅助功能')

    def ax(self, *args):
        result = subprocess.run([str(self.build_dir / 'ax'), *map(str, args)], capture_output=True, text=True, encoding='utf-8',
                                timeout=20)
        if result.returncode:
            log(f'ax {" ".join(map(str, args))} exited {result.returncode}: {result.stderr.strip()[-300:]}')
            return {}
        return json.loads(result.stdout or '{}')

    def prepare_settings(self):
        """Mini, the front-window scope and the plug-ins collaboration needs in the console's config.json; agentd's
        blacklist in allow mode with only the fixture allowed, so nothing but it can be streamed or acted on. The files
        as they were go to the backup and come back in restore_settings."""
        if not self.config_path.exists():
            raise NotRun('先启动一次开发控制台，让它写出 support/config.json')
        self.backup.mkdir(parents=True, exist_ok=True, mode=0o700)
        for source in (self.config_path, self.blacklist_path):
            target, absent = self.backup / source.name, self.backup / (source.name + '.absent')
            if source.exists() and not target.exists() and not absent.exists():
                target.write_bytes(source.read_bytes())
                target.chmod(0o600)
            elif not source.exists() and not target.exists():
                absent.touch(mode=0o600)
        config = json.loads(self.config_path.read_text(encoding='utf-8'))
        # The run picks wheel items and reads the bar by their Chinese labels.
        config.update(live_provider=MODEL, live_scope='window', ui_language='zh-Hans')
        config['plugins'] = {**config.get('plugins', {}), 'screen_live': True, 'screen_reading': True, 'computer_use': True,
                             'screen_awareness': True}
        self._write(self.config_path, config)
        rules = json.loads(self.blacklist_path.read_text(encoding='utf-8')) if self.blacklist_path.exists() else {'schema': 1}
        rules.update(mode='allow', allow={'bundle_ids': [FIXTURE_BUNDLE], 'app_names': [], 'domains': []})
        self.blacklist_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._write(self.blacklist_path, rules)

    @staticmethod
    def _write(path, value):
        temporary = path.with_name(path.name + '.live-e2e')
        temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False), encoding='utf-8')
        temporary.chmod(0o600)
        temporary.replace(path)

    def restore_settings(self):
        for target in (self.config_path, self.blacklist_path):
            saved = self.backup / target.name
            if saved.exists():
                temporary = target.with_name(target.name + '.live-e2e')
                temporary.write_bytes(saved.read_bytes())
                temporary.chmod(0o600)
                temporary.replace(target)
                saved.unlink()
            elif (absent := self.backup / (target.name + '.absent')).exists():
                target.unlink(missing_ok=True)
                absent.unlink()

    def fixture_command(self):
        return [str(self.fixture_exe), str(STEPS), str(self.ledger_path)]

    def start_fixture(self):
        self.ledger_path.unlink(missing_ok=True)
        self.fixture = subprocess.Popen(self.fixture_command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                        encoding='utf-8')
        ready = json.loads(self.fixture.stdout.readline())
        self.fixture_window = ready['window']
        threading_drain(self.fixture.stdout)
        log(f'fixture pid={self.fixture.pid} window={self.fixture_window}')

    def tell_fixture(self, command):
        self.fixture.stdin.write(command + '\n')
        self.fixture.stdin.flush()

    def ledger(self):
        if not self.ledger_path.exists():
            return []
        records, broken = [], 0
        # The last line, without its newline yet, is still being written.
        for line in self.ledger_path.read_text(encoding='utf-8').split('\n')[:-1]:
            if not line.strip():
                continue
            try:
                records.append(json.loads(line))
            except ValueError:
                broken += 1
        note = f'目标窗口的账本有 {broken} 行读不了，已跳过'
        if broken and note not in self.events:
            self.events.append(note)
        return records

    def fixture_tree(self):
        return self.ax('tree', self.fixture.pid)

    def front_is_fixture(self):
        return self.ax('front').get('pid') == self.fixture.pid

    def focus_owner(self):
        """What has the keyboard focus on this desktop, for a note."""
        front = self.ax('front')
        shell = self.shell_pids()
        owner = lambda pid: 'fixture' if pid == self.fixture.pid else 'shell' if pid in shell else 'other'  # noqa: E731
        top = front.get('top') or {}
        # Another program's window name and owner stay out of the report.
        if owner(top.get('pid')) == 'other':
            top = {k: v for k, v in top.items() if k not in ('name', 'owner')}
        return {**front, 'is': owner(front.get('pid')), 'top': top}

    def bring_fixture_front(self):
        if self.front_is_fixture():
            return True
        self.tell_fixture('front')
        return bool(wait(self.front_is_fixture, 3, 0.2))

    def shot(self, name):
        target = self.out / 'shots' / f'{name}.png'
        target.parent.mkdir(exist_ok=True)
        subprocess.run(['screencapture', '-x', '-o', '-l', str(self.fixture_window), str(target)], timeout=20)

    # ---- the dev console

    def shell_args(self):
        return ['--no-push-to-talk', f'--remote-debugging-port={DEBUG_PORT}', f'--open-desktop-command=ring@{RING_AFTER}']

    def start_console(self):
        for port in (CONSOLE_PORT, AGENTD_PORT, DEBUG_PORT):
            if listening(port):
                raise NotRun(f'端口 {port} 已被占用（另一个开发控制台或调试端口在跑）；等它结束后再跑')
        self.console_log = (self.out / 'console.log').open('ab')
        with fifo_lock.held('private-build', 'live-e2e console build'):
            self.console = subprocess.Popen([sys.executable, '-I', str(ROOT / 'tools/dev/dev_console.py'), '--attention',
                                             *self.shell_args()[1:]], stdout=self.console_log, stderr=subprocess.STDOUT,
                                            stdin=subprocess.DEVNULL, start_new_session=True)
            self.wait_shell()

    def console_state(self):
        status, body = http_json(CONSOLE_PORT, 'GET', '/api/state')
        return body if status == 200 else None

    def wait_shell(self):
        def running():
            if self.console.poll() is not None:
                raise NotRun(f'开发控制台退出了（{self.console.returncode}），见 console.log')
            state = self.console_state() or {}
            shell = state.get('components', {}).get('shell', {})
            if shell.get('phase', '').startswith('failed'):
                raise NotRun(f'外壳没起来：{shell["phase"]}')
            # The console calls a shell under this run's own gpu lock `gpuHold`, and then asks agentd nothing.
            return shell.get('phase') in ('running', 'gpuHold') and \
                (http_json(AGENTD_PORT, 'GET', '/health')[1] or {}).get('status') == 'ok'
        if not wait(running, 3600, 1):
            raise NotRun('外壳和 agentd 一小时内没起来')

    def end_session(self):
        """Ends the session as the user does, with the bar's 结束协作."""
        if self.bar:
            try:
                self.bar.evaluate("document.querySelector('#end').click()")
            except (OSError, RuntimeError):
                pass
            wait(lambda: not (self.live_state() or {}).get('on'), 10, 0.2)

    def restart_shell(self):
        self.end_session()
        self.close_pages()
        with fifo_lock.held('private-build', 'live-e2e console build'):
            status, _ = http_json(CONSOLE_PORT, 'POST', '/api/start', {'component': 'shell', 'checkout': str(ROOT),
                                                                       'args': self.shell_args()}, timeout=60)
            if status != 200:
                raise NotRun(f'开发控制台没接受重启外壳（{status}）')
            time.sleep(2)
            self.wait_shell()

    def stop_console(self):
        self.close_pages()
        if self.console and self.console.poll() is None:
            os.kill(self.console.pid, signal.SIGTERM)
            try:
                self.console.wait(timeout=90)
            except subprocess.TimeoutExpired:
                os.killpg(self.console.pid, signal.SIGKILL)
                self.console.wait()

    def shell_pids(self):
        return tree_pids(self.console.pid) if self.console and self.console.poll() is None else []

    def electron_main(self):
        for pid in self.shell_pids():
            command = command_of(pid)
            if '/Electron.app/Contents/MacOS/Electron' in command and '--type=' not in command:
                return pid
        return None

    def ui_token(self):
        try:
            return json.loads((self.state / 'ui-runtime.json').read_text(encoding='utf-8'))['ui_token']
        except (OSError, ValueError, KeyError):
            return None

    def live_state(self):
        token = self.ui_token()
        if token is None:
            return None
        status, body = http_json(AGENTD_PORT, 'GET', '/live/state', token=token)
        return body if status == 200 else None

    def key_ready(self):
        """Raises NotRun when collaboration cannot start for want of its model key; the dev console's has one."""

    def read_speech(self):
        """Whether agentd may voice a reply, from the mouth_voice block of /diag/state; only read, never changed."""
        token = self.ui_token()
        status, body = http_json(AGENTD_PORT, 'GET', '/diag/state', token=token) if token else (0, None)
        block = (body or {}).get('mouth_voice') if status == 200 else None
        self.speech = {k: block.get(k) for k in ('voice', 'muted', 'character_voice', 'avatar_visible', 'speech_failed')} \
            if block else None

    def voiced(self):
        return evidence.voiced(self.speech) is True

    def usage(self):
        state = self.live_state() or {}
        usage = dict(state.get('usage') or {})
        usage['_session'] = state.get('session_id')
        return usage

    # ---- pages

    def close_pages(self):
        for page in self.pages.values():
            page.close()
        self.pages = {}
        if self.bar:
            self.bar.close()
        self.bar = None

    def page(self, target):
        if target['id'] not in self.pages:
            self.pages[target['id']] = cdp.Page(target['webSocketDebuggerUrl'])
        return self.pages[target['id']]

    def find_page(self, test):
        for target in cdp.targets(DEBUG_PORT):
            if target.get('type') != 'page' or 'webSocketDebuggerUrl' not in target:
                continue
            try:
                if self.page(target).evaluate(test):
                    return target
            except (OSError, RuntimeError):
                self.pages.pop(target['id'], None)
        return None

    def wheel_items(self, page):
        return page.evaluate("[...document.querySelectorAll('[data-stub=GameWheel] [role=menuitem]')]"
                             ".map(e => [e.getAttribute('aria-label'), e.getAttribute('aria-disabled') === 'true'])") or []

    # ---- logs and records

    def mark(self):
        return {name: path.stat().st_size if path.exists() else 0 for name, path in self.logs.items()} | {'t': time.time()}

    def log_slice(self, start, end):
        def read(path, offset, size):
            if not path.exists():
                return b''
            with path.open('rb') as f:
                f.seek(offset)
                return f.read(size)
        texts = {}
        for name, path in self.logs.items():
            if end[name] < start[name]:
                # Rotated in between (the shell copies its log to <name>.1 and empties it): the old one's rest, the new head.
                data = read(path.with_name(path.name + '.1'), start[name], -1) + read(path, 0, end[name])
            else:
                data = read(path, start[name], end[name] - start[name])
            texts[name] = data.decode('utf-8', errors='replace')
        return texts

    def keep_logs(self, texts):
        """The run's slices of the logs, where they would not otherwise come back; the dev console keeps its own."""

    def journal(self, since, until=None):
        path = self.state / 'agentd.sqlite'
        with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)) as db:
            rows = db.execute("SELECT t_wall, status, trace_id, event FROM trace_events WHERE kind = 'live.step' AND stored_at >= ? "
                              'ORDER BY id', (since - 1,)).fetchall()
            speech = db.execute("SELECT t_wall, kind FROM trace_events WHERE kind IN ('playback.started', 'speech.first_audio') "
                                'AND stored_at >= ? ORDER BY id', (since,)).fetchall()
        steps = [{'t': evidence.epoch(t), 'status': status, 'trace': trace, 'attrs': json.loads(event).get('attrs', {})}
                 for t, status, trace, event in rows]
        steps = [s for s in steps if s['t'] is not None and (until is None or s['t'] <= until)]
        audio = [evidence.epoch(t) for t, kind in speech if kind == 'playback.started']
        return evidence.turns(steps), [a for a in audio if a is not None]

    # ---- the bar

    RECORDER = """(() => {
      if (window.__e2e) return true;
      const rec = window.__e2e = [];
      const s = document.querySelector('main>span[role=status]');
      let last = '';
      const note = () => {
        const r = {t: Date.now() / 1000, text: s.textContent, reply: s.hasAttribute('data-reply'), progress: s.hasAttribute('data-progress'),
          review: !document.querySelector('#review').hidden, manual: !document.querySelector('#manual').hidden,
          interrupt: !document.querySelector('#interrupt').hidden, standby: !document.querySelector('#standby').hidden,
          resting: document.querySelector('b').title || ''};
        const key = JSON.stringify({...r, t: 0});
        if (key !== last) { last = key; rec.push(r); }
      };
      new MutationObserver(note).observe(document.body, {subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ['hidden', 'data-reply', 'data-progress', 'title']});
      note();
      return true;
    })()"""

    def attach_bar(self):
        target = self.find_page("!!document.querySelector('textarea#request')")
        if not target:
            return None
        self.bar = cdp.Page(target['webSocketDebuggerUrl'])
        self.bar.evaluate(self.RECORDER)
        return target

    def record(self):
        return self.bar.evaluate('window.__e2e') or []

    # The bar's input field and what stands around it, read when typed text did not arrive.
    FIELD = """(() => {
      const i = document.querySelector('#request'), a = document.activeElement;
      return {value: i.value, readOnly: i.readOnly, disabled: i.disabled, formHidden: document.querySelector('form').hidden,
        shown: !!i.offsetParent, focused: a === i, active: a ? (a.id || a.tagName) : null, pageFocus: document.hasFocus(),
        status: document.querySelector('main>span[role=status]').textContent, review: !document.querySelector('#review').hidden,
        manual: !document.querySelector('#manual').hidden, standby: !document.querySelector('#standby').hidden};
    })()"""
    CARD = """(() => ({review: !document.querySelector('#review').hidden, manual: !document.querySelector('#manual').hidden,
      summary: document.querySelector('#summary').textContent || document.querySelector('#original').value}))()"""

    def center(self, selector):
        return self.bar.evaluate(f"(() => {{ const r = document.querySelector('{selector}').getBoundingClientRect();"
                                 'return [r.x + r.width / 2, r.y + r.height / 2]; })()')

    def submit(self, text):
        """Clicks the bar's input, types `text` and presses Enter, all as page input events; the Enter's time. When the
        text does not arrive, what the field, the bar, agentd and the desktop focus were goes to the repeat's notes, and a
        card the bar shows instead of its field is answered before the one retry."""
        for attempt in (1, 2):
            self.bar.click(*self.center('#request'))
            if self.bar.evaluate("document.querySelector('#request').value"):
                self.bar.select_all()
            self.bar.type_text(text)
            field = self.bar.evaluate(self.FIELD)
            if field['value'] == text:
                break
            state = self.live_state() or {}
            seen = {**field, 'phase': state.get('phase'), 'dormant': bool(state.get('dormant')), 'focus': self.focus_owner()}
            log(f'typed text missed the bar: {json.dumps(seen, ensure_ascii=False)}')
            if attempt == 2:
                raise NotRun(f'输入事件没有进到协作栏的输入框（重试后仍是；{json.dumps(seen, ensure_ascii=False)}）')
            self.events.append(f'第一次输入没进到输入框：{json.dumps(seen, ensure_ascii=False)}')
            if seen['phase'] in evidence.CARDS:
                self.answer_card(False)
                self.settle(None, 60)
        enter = time.time()
        self.bar.key('Enter', 'Enter', 13, '\r')
        return enter

    def answer_card(self, approve):
        """Presses the button of the bar's card the user who typed the request would (evidence.card_button), by a click in
        the bar's page, and notes the card."""
        card = wait(lambda: (lambda c: c if c['review'] or c['manual'] else None)(self.bar.evaluate(self.CARD)), 3, 0.1)
        if not card:
            self.events.append(f'agentd 说有卡（{(self.live_state() or {}).get("phase")}），栏里 3 s 内没出现')
            return
        button = evidence.card_button(card, approve, FIXTURE_TITLE)
        self.bar.click(*self.center('#' + button))
        kind = '代填卡' if card['manual'] else '确认卡'
        label = BAR[{'approve': 'confirm', 'decline': 'decline', 'dismiss': 'dismiss'}[button]]
        self.events.append(f'栏里出现{kind}「{card["summary"]}」，按了「{label}」')
        wait(lambda: (self.live_state() or {}).get('phase') not in evidence.CARDS, 5, 0.1)

    def idle(self, seconds=300, since=None):
        """Until agentd runs no request and, for the request typed at `since`, the bar shows its answer or result, or until
        a card waits for the user (evidence.turn_over); when agentd runs none for 10 s and the bar shows nothing, that goes
        to the notes. The state, None when the request still runs after `seconds`."""
        quiet = [None]

        def settled():
            state = self.live_state() or {}
            if not state.get('on'):
                raise NotRun(f'会话在场景中途结束了（ended={state.get("ended")}）')
            results = [r for r in self.record() if r['reply'] or r['text'] in RESULTS] if since else []
            verdict = evidence.turn_over(state, results, since, ())
            if verdict in ('over', 'card'):
                return state
            if verdict == 'quiet':
                quiet[0] = quiet[0] or time.time()
                if time.time() - quiet[0] >= 10:
                    self.events.append(f'agentd 已没有请求在跑（{state.get("phase")}），栏里 10 s 内没出现回答或结果')
                    return state
                return None
            quiet[0] = None
            return None
        return wait(settled, seconds, 0.2)

    def settle(self, since, seconds, approve=False):
        """Waits out the request typed at `since`, answering each card it shows as its user would; the state, None when it
        still runs after `seconds`."""
        deadline = time.time() + seconds
        for _ in range(4):
            state = self.idle(max(1, deadline - time.time()), since)
            if not state or state.get('phase') not in evidence.CARDS:
                return state
            self.answer_card(approve)
        state = self.idle(max(1, deadline - time.time()), since)
        return state if state and state.get('phase') not in evidence.CARDS else None

    # ---- scenarios

    def open_session(self, first):
        """Opens the wheel through the shell's own open (its --open-desktop-command switch, the hot key's path), picks
        玩法 and then 协作 with number keys in the wheel's page, and waits for the bar and agentd's session."""
        if not self.bring_fixture_front():
            raise NotRun('目标窗口没能留在前台（用户正在用别的窗口）；需要在没人用这台机器时再跑')
        if first:
            self.start_console()
        else:
            self.restart_shell()
        wheel = wait(lambda: self.find_page("!!document.querySelector('[data-stub=GameWheel] [role=menuitem]')"), 300, 0.3)
        if not wheel:
            raise NotRun(f'外壳启动后 {RING_AFTER} s 应打开的轮盘 5 分钟内没出现')
        page = self.page(wheel)
        metrics, notes = {}, []
        play = next((label for label, _ in self.wheel_items(page) if label and label.split(' ', 1)[1] == '玩法'), None)
        if play is None:
            raise NotRun(f'轮盘第一层没有「玩法」：{self.wheel_items(page)}')
        number = play.split(' ', 1)[0]
        page.key(number, f'Digit{number}', 48 + int(number), number)

        def collaborate():
            return next(((label, off) for label, off in self.wheel_items(page) if label and label.split(' ', 1)[1] == '协作'), None)
        found = wait(collaborate, 2, 0.05)
        metrics['wheel_keys'] = found is not None
        if found is None:
            # The keys did not reach the wheel: its root takes focus only from the shell's window focus.
            page.evaluate("document.querySelector('[data-stub=GameWheel]').focus()")
            page.key(number, f'Digit{number}', 48 + int(number), number)
            found = wait(collaborate, 2, 0.05)
            notes.append('轮盘页面没有键盘焦点，按键前用脚本 focus() 了轮盘根节点')
            if found is None:
                raise NotRun(f'「玩法」下没有「协作」（开发者模式没开？）：{self.wheel_items(page)}')
        label, off = found
        if off:
            raise NotRun(f'「协作」是灰的：{page.evaluate("document.querySelector(\'[data-stub=GameWheel] [data-bad]\')?.textContent")}')
        self.key_ready()
        number = label.split(' ', 1)[0]
        # Its ps scan comes before the pick's clock starts.
        electron = self.electron_main()
        before = self.mark()
        pick = time.time()
        page.key(number, f'Digit{number}', 48 + int(number), number)
        times, polls = {}, [0]

        def progressed():
            now = time.time()
            polls[0] += 1
            if 'bar' not in times:
                if self.attach_bar():
                    times['bar'] = now
            if 'bar' in times and 'ready' not in times and self.bar.evaluate("!!document.querySelector('#send').getAttribute('aria-label')"):
                times['ready'] = time.time()
            if 'on' not in times and (self.live_state() or {}).get('on'):
                times['on'] = time.time()
            # A dialog is looked for twice a second: each look starts a process.
            if electron and 'dialog' not in times and 'bar' not in times and polls[0] % 8 == 0:
                for window in self.ax('tree', electron).get('windows', []):
                    titles = [c.get('title') for c in window.get('controls', []) if c['role'] == 'AXButton']
                    if ENTRY['start'] in titles:
                        times['dialog'] = time.time()
                        self.ax('press', electron, ENTRY['start'])
                    elif LABELS['dialog']['ok'] in titles:
                        texts = [c.get('value') for c in window.get('controls', []) if c['role'] == 'AXStaticText']
                        self.ax('press', electron, LABELS['dialog']['ok'])
                        raise NotRun(f'外壳弹了提示，没有开始协作：{" ".join(filter(None, texts))}')
            return 'ready' in times and 'on' in times
        if not wait(progressed, 60, 0.05):
            raise NotRun(f'选了「协作」后 60 s 内协作栏或会话没起来：{sorted(times)}')
        state = self.live_state()
        if state.get('scope') != 'window':
            raise NotRun(f'会话的范围是 {state.get("scope")}，不是前台窗口；停止，以免看到别的窗口')
        if state.get('usage', {}).get('model') != MODEL:
            raise NotRun(f'会话的模型是 {state.get("usage", {}).get("model")}，不是 {MODEL}')
        focus = self.bar.evaluate("[document.activeElement && document.activeElement.id, document.hasFocus()]")
        metrics.update(pick_to_bar_ms=evidence.ms(pick, times['bar']), pick_to_bar_ready_ms=evidence.ms(pick, times['ready']),
                       pick_to_session_on_ms=evidence.ms(pick, times['on']), consent_dialog='dialog' in times,
                       input_focused=focus[0] == 'request', bar_window_focused=bool(focus[1]),
                       fixture_front=self.front_is_fixture())
        if 'dialog' in times:
            notes.append(f'首次说明框出现，{evidence.ms(pick, times["dialog"])} ms 后用辅助功能按了「{ENTRY["start"]}」')
        if not metrics['fixture_front']:
            notes.append(f'选完协作后目标窗口不在前台（前台是 {json.dumps(self.focus_owner(), ensure_ascii=False)}），'
                         '已让它回到前台（用户此时要自己点一下目标窗口）')
            self.bring_fixture_front()
        self.session_usage = self.usage()
        self.read_speech()
        return metrics, notes, before

    def ready(self):
        """Until the request before has ended, a card it left answered as declined."""
        if not self.settle(None, 60):
            raise NotRun('上一个请求 60 s 内没结束')

    def reset_fixture(self):
        """Puts the fixture back at step 1 and, when that changed it, waits up to 5 s for agentd to receive the changed
        window, as a person sees it before typing: a frame arriving after the request cancels it as view_changed. NotRun
        when the fixture does not read back at step 1."""
        step = evidence.step_of(self.fixture_tree())
        frames = self.usage().get('frames_received', 0)
        self.tell_fixture('reset')
        time.sleep(0.5)
        if step and step[0] != 1:
            if not wait(lambda: self.usage().get('frames_received', 0) > frames, 5, 0.1):
                self.events.append('目标窗口回到第 1 步后 5 s 内 agentd 没收到新画面')
        step = evidence.step_of(self.fixture_tree())
        if not step or step[0] != 1:
            raise NotRun(f'目标窗口没回到第 1 步（读回 {step}）')

    def one_request(self, name, text, timeout, approve=False):
        """Types one request into the bar and waits until agentd finishes it; what every request scenario measures."""
        self.ready()
        self.reset_fixture()
        if not self.bring_fixture_front():
            raise NotRun('目标窗口没能留在前台')
        usage = self.usage()
        enter = self.submit(text)
        if not self.settle(enter, timeout, approve):
            self.events.append(f'{timeout} s 内请求没结束')
        done = time.time()
        return enter, done, usage

    def accepted_ms(self, record, since):
        """ms from `since` to the bar's first status after 「发送中…」; None, and a note, when that is 「未能提交」."""
        first = next((r for r in evidence.status_after(record, since) if r['text'] not in ('', BAR['sending'])), None)
        if first and first['text'] == BAR['failed']:
            self.events.append('提交失败')
            return None
        return evidence.ms(since, first and first['t'])

    def finish(self, name, enter, done, usage, extra_wait=1.0):
        time.sleep(extra_wait)
        requests, audio = self.journal(enter - 1)
        if self.voiced() and not any(evidence.playback_ms(t) is not None for t in requests):
            # Her first clause can start playing after the bar shows the whole reply.
            def played():
                read = self.journal(enter - 1)
                return read if any(evidence.playback_ms(t) is not None for t in read[0]) else None
            requests, audio = wait(played, PLAYBACK_WAIT, 0.5) or (requests, audio)
        record = evidence.status_after(self.record(), enter)
        ledger = self.ledger()
        tree = self.fixture_tree()
        delta = evidence.usage_delta(usage, self.usage())
        mine = [t for t in requests if t['started'] is not None and t['started'] >= enter - 1]
        timings = mine[0]['timings_ms'] if mine else {}
        fixed = set(BAR.values())
        metrics = {
            'enter_to_accepted_ms': self.accepted_ms(record, enter),
            'enter_to_first_text_ms': evidence.first_status(record, enter, lambda r: r['text'] not in fixed and r['text'] != ''),
            'enter_to_first_audio_ms': evidence.ms(enter, next((a for a in audio if a >= enter), None)),
            'submit_to_first_frame': timings.get('submit_to_first_frame'),
            **evidence.request_timings(mine[0] if mine else None),
            'requests': delta.get('requests'), 'input_tokens': delta.get('input_tokens'),
            'output_tokens': delta.get('output_tokens'), 'image_tokens': delta.get('image_tokens'),
            **{k: v for k, v in evidence.journal_counts(mine).items() if k in ('unknown_results', 'malformed_lines', 'ignored_lines')},
        }
        detail = {'record': record, 'journal': mine, 'ledger': [e for e in ledger if e['t'] >= enter - 1], 'tree': tree,
                  'usage': delta, 'refusals': evidence.journal_counts(mine)['refusals'], 'seconds': round(done - enter, 1)}
        self.shot(name)
        return metrics, detail, record, mine, ledger, tree

    def scenario_ask(self, i):
        enter, done, usage = self.one_request('ask', PROMPTS['ask'], 120)
        metrics, detail, record, _, _, tree = self.finish(f'ask-{i}', enter, done, usage)
        replies = [r['text'] for r in record if r['reply']]
        expected = len(evidence.content_buttons(tree, FIXTURE_TITLE))
        answer = f'回答：「{replies[-1] if replies else "（栏里没有回答）"}」'
        if not expected:
            metrics['answer_matches'] = None
            return metrics, [f'{answer}；读回失败，读不到窗口的按钮，无法核对'], detail
        metrics['answer_matches'] = bool(replies) and evidence.answer_matches(replies[-1], expected)
        notes = [f'{answer}；窗口实际有 {expected} 个按钮（不含标题栏三个圆钮）']
        return metrics, notes, detail

    def scenario_act_one(self, i):
        enter, done, usage = self.one_request('act-one', PROMPTS['act-one'], 120, approve=True)
        metrics, detail, record, mine, ledger, tree = self.finish(f'act-one-{i}', enter, done, usage)
        presses = evidence.presses_between(ledger, enter)
        fixed = set(BAR.values())
        texts = [r for r in record if r['text'] and r['text'] not in fixed]
        first_press = presses[0]['t'] if presses else None
        announce = next((r for r in texts if first_press is None or r['t'] <= first_press), None)
        step = evidence.step_of(tree)
        metrics.update(enter_to_announce_ms=evidence.ms(enter, announce and announce['t']),
                       enter_to_first_press_ms=evidence.ms(enter, first_press),
                       enter_to_result_ms=evidence.ms(enter, result_time(record)),
                       step_after=step and step[0], presses=len(presses), review_shown=any(r['review'] for r in record))
        notes = [f'栏里依次出现：{" → ".join(r["text"] for r in record if r["text"])}']
        return metrics, notes, detail

    def scenario_act_many(self, i):
        enter, done, usage = self.one_request('act-many', PROMPTS['act-many'], 420, approve=True)
        metrics, detail, record, mine, ledger, tree = self.finish(f'act-many-{i}', enter, done, usage)
        presses = evidence.presses_between(ledger, enter)
        step = evidence.step_of(tree)
        fixed = set(BAR.values())
        texts = [r for r in record if r['text'] and r['text'] not in fixed]
        progress = [ms for t in mine for ms in t['progress_ms']]
        metrics.update(steps_verified=sum((t['end'] or {}).get('verified', 0) for t in mine), presses=len(presses),
                       step_after=step and step[0], progress_lines=len(progress),
                       # The bar's own lines between the announcement and the answer, a repeated one too.
                       progress_lines_shown=len([r for r in texts if not r['reply']][1:]),
                       total_ms=evidence.ms(enter, result_time(record)),
                       review_shown=any(r['review'] for r in record))
        notes = [f'进度行（距提交 ms）：{progress}', f'栏里依次出现：{" → ".join(r["text"] for r in texts)}']
        if step and step[0] != STEPS:
            notes.append(f'停在 Step {step[0]} of {step[1]}')
        return metrics, notes, detail

    def scenario_stop(self, i):
        self.ready()
        self.reset_fixture()
        if not self.bring_fixture_front():
            raise NotRun('目标窗口不在前台')
        usage = self.usage()
        enter = self.submit(PROMPTS['act-many'])

        def third():
            if len(evidence.presses_between(self.ledger(), enter, button='Next')) >= 3:
                return True
            if (self.live_state() or {}).get('phase') in evidence.CARDS:
                self.answer_card(True)
            return False
        if not wait(third, 180, 0.05):
            metrics, detail, *_ = self.finish(f'stop-{i}', enter, time.time(), usage)
            raise NotRun(f'180 s 内没点到第三步，无法测「等等」：{detail["ledger"]}')
        stop = self.submit(PROMPTS['stop'])
        if not self.settle(stop, 120):
            self.events.append('120 s 内「等等」没结束')
        settled = time.time()
        time.sleep(5)
        metrics, detail, record, mine, ledger, tree = self.finish(f'stop-{i}', enter, settled, usage)
        after = evidence.presses_between(ledger, stop)
        state = self.live_state() or {}
        step = evidence.step_of(tree)
        metrics = {k: metrics[k] for k in ('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results',
                                           'malformed_lines', 'ignored_lines')}
        metrics.update(enter_to_last_press_ms=evidence.ms(stop, after[-1]['t']) if after else 0, presses_after_stop=len(after),
                       presses_after_settle=len(evidence.presses_between(ledger, settled)), session_on_after=state.get('on') is True,
                       step_after=step and step[0],
                       enter_to_accepted_ms=self.accepted_ms(record, stop),
                       # Who decided what 「等等」 means, and the intervals of that request.
                       **evidence.request_timings(evidence.request_at(mine, stop)))
        notes = [f'「等等」时已点 {len(evidence.presses_between(ledger, enter, stop))} 次；栏里依次出现：'
                 f'{" → ".join(r["text"] for r in evidence.status_after(record, stop) if r["text"])}']
        return metrics, notes, detail

    def scenario_ask_while_acting(self, i):
        """The many-step task, then a question typed after the target's third press; whether her work went on."""
        self.ready()
        self.reset_fixture()
        if not self.bring_fixture_front():
            raise NotRun('目标窗口不在前台')
        usage = self.usage()
        enter = self.submit(PROMPTS['act-many'])

        def third():
            if len(evidence.presses_between(self.ledger(), enter, button='Next')) >= 3:
                return True
            if (self.live_state() or {}).get('phase') in evidence.CARDS:
                self.answer_card(True)
            return False
        if not wait(third, 180, 0.05):
            self.finish(f'ask-while-acting-{i}', enter, time.time(), usage)
            raise NotRun('180 s 内没点到第三步，无法测操作中提问')
        ask = self.submit(PROMPTS['ask-while-acting'])
        if not self.settle(ask, 420, True):
            self.events.append('420 s 内提问和操作没结束')
        settled = time.time()
        time.sleep(2)
        metrics, detail, record, mine, ledger, tree = self.finish(f'ask-while-acting-{i}', enter, settled, usage)
        state = self.live_state() or {}
        step = evidence.step_of(tree)
        metrics = {k: metrics[k] for k in ('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results',
                                           'malformed_lines', 'ignored_lines')}
        metrics.update(evidence.asked_while_acting(ledger, record, enter, ask, step and step[0], STEPS),
                       step_after=step and step[0], session_on_after=state.get('on') is True,
                       enter_to_accepted_ms=self.accepted_ms(record, ask),
                       # The question's own request: who routed it and where its time went.
                       **evidence.request_timings(evidence.request_at(mine, ask)))
        notes = [f'提问时已点 {len(evidence.presses_between(ledger, enter, ask))} 次；栏里依次出现：'
                 f'{" → ".join(r["text"] for r in evidence.status_after(record, ask) if r["text"])}']
        if step and step[0] != STEPS:
            notes.append(f'停在 Step {step[0]} of {step[1]}')
        return metrics, notes, detail

    def poke(self):
        """The fixture moves the pointer to a blank spot of its window and clicks once, with input no helper marked: the
        user's own. When it did, from the ledger."""
        asked = time.time()
        self.tell_fixture('poke')
        found = wait(lambda: next((e['t'] for e in self.ledger() if e['event'] == 'poke' and e['t'] >= asked), None), 5, 0.05)
        if not found:
            raise NotRun('测试窗口没有完成模拟的用户点击')
        return found

    def scenario_yield(self, i):
        self.ready()
        self.reset_fixture()
        if not self.bring_fixture_front():
            raise NotRun('目标窗口不在前台')
        usage = self.usage()
        enter = self.submit(PROMPTS['act-many'])

        def third():
            if len(evidence.presses_between(self.ledger(), enter, button='Next')) >= 3:
                return True
            if (self.live_state() or {}).get('phase') in evidence.CARDS:
                self.answer_card(True)
            return False
        if not wait(third, 180, 0.05):
            self.finish(f'yield-{i}', enter, time.time(), usage)
            raise NotRun('180 s 内没点到第三步，无法测让开')
        poked = self.poke()
        if not self.settle(enter, 420, True):
            self.events.append('420 s 内请求没结束')
        done = time.time()
        metrics, detail, record, mine, ledger, tree = self.finish(f'yield-{i}', enter, done, usage)
        step = evidence.step_of(tree)
        metrics = {k: metrics[k] for k in ('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results',
                                           'malformed_lines', 'ignored_lines')}
        metrics.update(evidence.yielded(ledger, enter, poked, STEPS), step_after=step and step[0],
                       **evidence.request_timings(mine[0] if mine else None))
        notes = [f'栏里依次出现：{" → ".join(r["text"] for r in evidence.status_after(record, poked) if r["text"])}']
        if step and step[0] != STEPS:
            notes.append(f'停在 Step {step[0]} of {step[1]}')
        return metrics, notes, detail

    def scenario_dormant_wake(self, i):
        self.ready()
        # The field holds the keyboard focus as the user leaves it after typing; the click itself counts as presence.
        self.bar.click(*self.center('#request'))
        idle_from = time.time()
        start = self.mark()
        usage = self.usage()
        dormant = wait(lambda: (self.live_state() or {}).get('dormant'), 100, 0.5)
        if not dormant:
            raise NotRun('空闲 100 s 会话也没进入待命')
        dormant_at = time.time()
        held = self.usage()
        time.sleep(10)
        held_after = self.usage()
        if not (self.live_state() or {}).get('dormant'):
            raise NotRun('待命 10 s 后按键前，会话已不在待命（别的什么唤醒了它）')
        before_key = self.mark()
        field = self.bar.evaluate(self.FIELD)
        key = time.time()
        self.bar.key('Shift', 'ShiftLeft', 16)

        def awake():
            state = self.live_state() or {}
            return state.get('on') and not state.get('dormant') and state.get('phase') != 'waking'
        woke = wait(awake, 10, 0.05)
        by_key = bool(woke)
        if not woke:
            self.events.append(f'按 Shift 时输入框{"有" if field["focused"] else "没有"}焦点（焦点在 {field["active"]}），10 s 内会话'
                               f'没醒（phase={(self.live_state() or {}).get("phase")}）；改为点一下输入框')
            self.bar.click(*self.center('#request'))
            woke = wait(awake, 30, 0.05)
        awake_at = time.time() if woke else None
        enter = self.submit(PROMPTS['wake'])
        if not self.settle(enter, 120):
            self.events.append('120 s 内请求没结束')
        metrics, detail, record, *_ = self.finish(f'dormant-wake-{i}', enter, time.time(), usage)
        texts = self.log_slice(start, before_key)
        agentd = evidence.log_lines(texts['agentd'])
        shell = evidence.log_lines(texts['shell'])
        logged = evidence.first(agentd, 'live session dormant')
        accepted = metrics['enter_to_accepted_ms']
        metrics = {k: metrics[k] for k in ('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results')} | \
            {k: metrics.get(k) for k in evidence.TIMING_KEYS}
        # A click that woke it is the user's presence, not the key: the key times stay empty.
        metrics.update(idle_to_dormant_s=round((logged or dormant_at) - idle_from, 1), dormant_logged=logged is not None,
                       frames_while_dormant=held_after.get('frames_received', 0) - held.get('frames_received', 0),
                       stream_starts_while_dormant=sum(1 for line in shell if line['t'] and line['t'] >= dormant_at
                                                       and line['message'].startswith('LIVE stream window=')),
                       key_to_awake_ms=evidence.ms(key, awake_at) if by_key else None, woke_by_key=by_key,
                       key_to_accepted_ms=evidence.ms(key, enter + accepted / 1000) if by_key and accepted is not None
                       else None)
        notes = ['按键是协作栏页面里的一次 Shift 按下（不打字），输入框在空闲前由一次点击取得焦点；醒来后再输入一句请求']
        return metrics, notes, detail


def result_time(record):
    """When the bar showed a request's result: its last answer, else its failure; None when it showed neither."""
    shown = [r for r in record if r['reply']] or [r for r in record if r['text'] == BAR['failed']]
    return shown[-1]['t'] if shown else None


def threading_drain(stream):
    import threading
    threading.Thread(target=lambda: [None for _ in stream], daemon=True).start()


REAL = ['开发控制台起的真外壳（Electron）、agentd、渲染器和 helper，当前检出的代码',
        '真实实时模型（live_provider 设为 gpt-realtime-2.1-mini），真实网络请求与计费',
        '外壳自己的轮盘打开路径（--open-desktop-command=ring，与快捷键同一个 open(ring)），轮盘页面里按数字键选「玩法」「协作」',
        '轮盘之后的协作入口、权限检查、首次说明框、会话开启、前台窗口范围的取帧、模型操作目标窗口（helper 的真实点击）',
        '协作栏页面：点输入框、输入文字、按回车，都是该页面收到的输入事件，走栏的真实提交、焦点交还和 /live/input',
        '读回：目标窗口自己的点击账本、外部进程经辅助功能读到的步数、agentd 日志、外壳日志、agentd.sqlite 的 live.step 记录、/live/state 用量']
BYPASSED = ['除「让开」场景外，键盘鼠标没有经过系统窗口服务：输入通过 Chrome DevTools 协议直接发给外壳的页面（规则禁止合成系统输入），'
            '所以没有测到「用户点协作栏让它成为键盘窗口」这一步，协作栏一直不是键盘窗口，提交时也不走焦点交还的等待',
            '「让开」场景里的「用户点击」是测试窗口自己合成的系统鼠标移动和点击（CGEvent 发到 HID 事件流），'
            '真的移动了指针；它不带 helper 的标记，所以算作用户的输入',
            '轮盘不是右键点角色打开的，而是外壳启动参数在启动后定时打开；所以每次「打开」都重启了外壳',
            '首次说明框用辅助功能按下「开始协作」（不是鼠标）',
            'agentd 的屏蔽名单临时改成「只读允许名单」，只允许测试窗口，防止看到或操作用户自己的窗口；结束后恢复原文件',
            '测试窗口是无 Dock 图标的辅助应用（accessory），由本工具拉到前台，用户的键盘焦点会被它抢走',
            '栏里出现确认卡或代填卡时，本工具像提问的用户那样经调试协议点栏里的按钮：代操作场景里点测试窗口的确认卡按「执行」，'
            '其他卡（例如问窗口时弹出的浏览器搜索卡）按「取消」，代填卡按「关闭」；每张卡和按了什么记在该次的备注里']
WINDOWS_REAL = ['Windows 构建主机登录用户的控制台会话里，本次同步代码的真外壳（Electron）、agentd 和 helper（ac-helper.exe）；'
                '角色是测试用的纯文字角色库，不起渲染器',
                REAL[1], REAL[2],
                '轮盘之后的协作入口、密钥检查、会话开启、前台窗口范围的取帧、模型操作目标窗口（helper 经 UI 自动化的真实点击）',
                REAL[4],
                '读回：目标窗口自己的点击账本和状态文件、agentd 日志、外壳日志、agentd.sqlite 的 live.step 记录、/live/state 用量']
WINDOWS_BYPASSED = [BYPASSED[0],
                    '「让开」场景里的「用户点击」是测试窗口自己合成的系统鼠标移动和点击（SendInput），真的移动了指针；'
                    '它不带 helper 的标记，所以算作用户的输入',
                    BYPASSED[2],
                    '首次说明框没有弹：它是系统对话框，规则不许合成输入去按，所以运行前在本次支持目录的 config.json 里记了'
                    '已同意（guide_seen 的 live_consent）',
                    'agentd 的屏蔽名单在本次运行自己的支持目录里设成「只读允许名单」，只允许测试窗口（livee2efixture.exe）；'
                    '这个目录只给本工具用，结束后不恢复',
                    '读回的按钮和步数是测试窗口自己写的状态文件，不是外部进程经 UI 自动化读到的',
                    '截图是测试窗口自己画的（DrawToBitmap），不截屏',
                    '测试窗口自己挂到当前前台窗口的输入线程（AttachThreadInput）再 SetForegroundWindow 上前台，不发输入；'
                    '主机 60 s 内有人用过键盘鼠标（GetLastInputInfo，不算本次请求里 helper 的点击）时不抢前台，记「未运行」',
                    BYPASSED[-1]]


def foreground_window():
    """{pid, class, title} of the window with the keyboard focus on this desktop; pid 0 when there is none."""
    import ctypes
    user32 = ctypes.WinDLL('user32')
    user32.GetForegroundWindow.restype = ctypes.c_void_p
    user32.GetWindowThreadProcessId.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
    user32.GetClassNameW.argtypes = user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    pid = ctypes.c_ulong(0)
    window = user32.GetForegroundWindow()
    kind, title = ctypes.create_unicode_buffer(256), ctypes.create_unicode_buffer(256)
    if window:
        user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
        user32.GetClassNameW(window, kind, 256)
        user32.GetWindowTextW(window, title, 256)
    return {'pid': pid.value, 'class': kind.value, 'title': title.value}


def foreground_pid():
    """The process of the window with the keyboard focus on this desktop; 0 when none."""
    return foreground_window()['pid']


def input_idle_seconds():
    """Seconds since the last keyboard or mouse input on this session (GetLastInputInfo); None when it gives none."""
    import ctypes

    class LastInput(ctypes.Structure):
        _fields_ = [('cbSize', ctypes.c_uint), ('dwTime', ctypes.c_uint)]
    kernel32 = ctypes.WinDLL('kernel32')
    kernel32.GetTickCount.restype = ctypes.c_uint
    info = LastInput(ctypes.sizeof(LastInput), 0)
    if not ctypes.WinDLL('user32').GetLastInputInfo(ctypes.byref(info)):
        return None
    return ((kernel32.GetTickCount() - info.dwTime) & 0xffffffff) / 1000


class WindowsHarness(Harness):
    """The same run in the Windows build host's console session: the fixture a WinForms executable read back from its own
    state file, the shell started as run --electron starts it, all on the run's own support directory, which keeps the
    model key between runs."""

    def __init__(self, out, work, support, wait_for_key):
        super().__init__(out, work)
        self.support, self.wait_for_key = support, wait_for_key
        self.state = support / 'agentd'
        self.config_path, self.blacklist_path = support / 'config.json', self.state / 'blacklist.json'
        self.logs = {'agentd': support / 'logs/agentd.log', 'shell': support / 'logs/companion.log', 'electron': out / 'console.log'}
        self.fixture_state = work / 'fixture-state.json'
        self.own_input_until = 0.0

    def build(self):
        self.build_dir.mkdir(parents=True, exist_ok=True)
        source, exe = HERE / 'fixture/fixture.cs', self.build_dir / windows.FIXTURE_EXE
        if not exe.exists() or exe.stat().st_mtime < source.stat().st_mtime:
            exe.unlink(missing_ok=True)
            done = subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', windows.build_command(source, exe)],
                                  capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300)
            if done.returncode or not exe.exists():
                raise NotRun(f'测试窗口编译失败：{(done.stdout + done.stderr).strip()[-600:]}')
        self.fixture_exe = exe

    def prepare_settings(self):
        python = os.environ.get('AGENTD_PYTHON')
        if not python:
            raise NotRun('没有 AGENTD_PYTHON（agentd 的 Python）；用 winrun.py 起本工具')
        self.state.mkdir(parents=True, exist_ok=True)
        config = json.loads(self.config_path.read_text(encoding='utf-8')) if self.config_path.exists() else None
        self._write(self.config_path, windows.config(config, str(ROOT), str(self.support), python, AGENTD_PORT, MODEL))
        rules = json.loads(self.blacklist_path.read_text(encoding='utf-8')) if self.blacklist_path.exists() else None
        self._write(self.blacklist_path, windows.allow_only_fixture(rules))

    def restore_settings(self):
        """The run's own support directory keeps its settings and the key for the next run."""

    def fixture_command(self):
        self.fixture_state.unlink(missing_ok=True)
        return [*super().fixture_command(), str(self.fixture_state)]

    def fixture_tree(self):
        """The fixture's state file as a tree, read again for half a second while it is missing or half written."""
        def read():
            try:
                return windows.tree(json.loads(self.fixture_state.read_text(encoding='utf-8')))
            except (OSError, ValueError):
                return None
        return wait(read, 0.4, 0.1) or windows.tree(None)

    def front_is_fixture(self):
        return foreground_pid() == self.fixture.pid

    def focus_owner(self):
        window = foreground_window()
        shell = self.console.pid if self.console else None
        owner = 'fixture' if window['pid'] == self.fixture.pid else 'shell' if window['pid'] == shell else 'other'
        # Another program's window title stays out of the report.
        return {**window, 'is': owner, **({'title': None} if owner == 'other' else {})}

    def bring_fixture_front(self):
        """As on macOS, but never while a person is using the host: then the scenario does not run."""
        idle = input_idle_seconds()
        if windows.person_present(idle, time.time(), self.own_input_until):
            raise NotRun(f'有人 {idle:.0f} s 前用过主机的键盘或鼠标；不和人抢前台，等主机空闲 60 s 后再跑')
        return super().bring_fixture_front()

    def idle(self, seconds=300, since=None):
        try:
            return super().idle(seconds, since)
        finally:
            # The helper's clicks (SendInput) count as input too: until just after the fixture's last press.
            presses = [e['t'] for e in self.ledger() if e.get('event') == 'press']
            if presses:
                self.own_input_until = max(self.own_input_until, max(presses) + 0.5)

    def poke(self):
        poked = super().poke()
        self.own_input_until = max(self.own_input_until, poked)
        return poked

    def shot(self, name):
        target = self.out / 'shots' / f'{name}.png'
        target.parent.mkdir(exist_ok=True)
        self.tell_fixture(f'shot {target}')
        wait(target.exists, 10, 0.2)

    def start_console(self):
        for port in (AGENTD_PORT, DEBUG_PORT):
            if listening(port):
                raise NotRun(f'端口 {port} 已被占用（另一个外壳或调试端口在跑）；等它结束后再跑')
        self.console_log = self.logs['electron'].open('ab')
        self.console = subprocess.Popen(windows.shell_command(str(ROOT), str(self.config_path), DEBUG_PORT, RING_AFTER),
                                        stdout=self.console_log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                        env={**os.environ, 'AGENTD_DEV_CATALOG': windows.catalog(str(ROOT))},
                                        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
        log(f'shell pid={self.console.pid}')
        self.wait_shell()

    def wait_shell(self):
        def running():
            if self.console.poll() is not None:
                raise NotRun(f'外壳退出了（{self.console.returncode}），见 console.log')
            return (http_json(AGENTD_PORT, 'GET', '/health')[1] or {}).get('status') == 'ok' and self.ui_token() is not None
        if not wait(running, 300, 1):
            raise NotRun('外壳和 agentd 5 分钟内没起来')

    def restart_shell(self):
        self.end_session()
        self.stop_console()
        self.start_console()

    def stop_console(self):
        """Quits the shell through its debugging port as a whole (Browser.close), and ends its process tree when it has
        not quit in a minute."""
        self.close_pages()
        if not self.console or self.console.poll() is not None:
            return
        url = cdp.browser(DEBUG_PORT)
        if url:
            try:
                cdp.Page(url).call('Browser.close')
            except (OSError, RuntimeError):
                pass
        try:
            self.console.wait(timeout=60)
        except subprocess.TimeoutExpired:
            log('shell did not quit in 60 s; ending its process tree')
            subprocess.run(['taskkill', '/T', '/F', '/PID', str(self.console.pid)], capture_output=True)
            self.console.wait(timeout=30)
        wait(lambda: not listening(AGENTD_PORT), 30, 0.5)

    def electron_main(self):
        return None

    def live_key(self):
        token = self.ui_token()
        return http_json(AGENTD_PORT, 'GET', '/live/key', token=token) if token else (0, None)

    def key_ready(self):
        hint = (f'需要在这次运行的外壳设置「{windows.KEY_SETTING}」里填一次协作专用的 OpenAI API Key（支持目录 {self.support}），'
                '之后的运行沿用它')
        status, body = self.live_key()
        if status == 200 and body.get('has_key') is True:
            return
        if status != 200:
            raise NotRun(f'agentd 答不了密钥检查（GET /live/key {status} {body}）')
        log(f'no model key: {hint}')
        if self.wait_for_key and wait(lambda: (self.live_key()[1] or {}).get('has_key') is True, self.wait_for_key, 2):
            log('model key saved')
            return
        raise NotRun(f'没有实时模型密钥（GET /live/key has_key=false，选「协作」会以 missing_api_key 停在「{ENTRY["key"]}」）；{hint}')

    def keep_logs(self, texts):
        folder = self.out / 'logs'
        folder.mkdir(exist_ok=True)
        for name in ('agentd', 'shell'):
            (folder / self.logs[name].name).write_text(texts[name], encoding='utf-8')


def problem_lines(texts):
    """The warning and error lines of log slices ({name: text}), one line each."""
    # A traceback's lines follow its line: its last one names the error.
    found = [f'{n}: {line["message"].splitlines()[0][:200]}' + (f' … {line["message"].splitlines()[-1][-160:]}'
                                                                 if '\n' in line['message'] else '')
             for n in ('agentd', 'shell') for line in evidence.problems(evidence.log_lines(texts[n]))]
    return found + [f'electron: {line[:300]}' for line in evidence.raw_problems(texts['electron'])]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--scenario', required=True, choices=SCENARIOS + ['all'])
    parser.add_argument('--repeats', type=int, default=1)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--work', type=Path, default=Path(os.environ.get('TMPDIR', '/tmp')) / 'live-e2e')
    parser.add_argument('--support', type=Path, help="Windows: the run's own support directory, kept with the model key")
    parser.add_argument('--wait-for-key', type=int, default=0, metavar='S',
                        help='Windows: without a model key, wait this long for one saved in the shell\'s settings')
    args = parser.parse_args(argv)
    # The gpu lock's wrapper stops a run with SIGTERM: the finally below still restores the settings and ends the console.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    if sys.platform not in ('darwin', 'win32'):
        sys.exit('live e2e: macOS or Windows only')
    if sys.platform == 'win32' and args.support is None:
        sys.exit('live e2e: Windows needs --support')
    if listening(INSTALLED_AGENTD_PORT) and AGENTD_PORT == INSTALLED_AGENTD_PORT:
        sys.exit('live e2e: refusing the installed app\'s port')
    args.out.mkdir(parents=True, exist_ok=True)
    args.work.mkdir(parents=True, exist_ok=True)
    wanted = SCENARIOS if args.scenario == 'all' else [args.scenario]
    on_windows = sys.platform == 'win32'
    # Before anything rewrites the console's settings or pulls the fixture in front of a console already running.
    for port in (AGENTD_PORT, DEBUG_PORT) if on_windows else (CONSOLE_PORT, AGENTD_PORT, DEBUG_PORT):
        if listening(port):
            sys.exit(f'live e2e: port {port} is in use (a dev console, shell or debugging port is running); run once it ends')
    h = WindowsHarness(args.out, args.work, args.support, args.wait_for_key) if on_windows else Harness(args.out, args.work)
    commit = subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', '--short=12', 'HEAD'], text=True, encoding='utf-8').strip()
    report = {'started': time.strftime('%Y-%m-%d %H:%M:%S %z'), 'commit': commit, 'model': MODEL, 'scope': 'window',
              'platform': sys.platform, 'real': WINDOWS_REAL if on_windows else REAL,
              'bypassed': WINDOWS_BYPASSED if on_windows else BYPASSED, 'scenarios': {}, 'totals': h.totals, 'problems': [],
              'sessions': []}
    run_start = h.mark()
    opened = False
    try:
        h.build()
        h.prepare_settings()
        h.start_fixture()
        for name in wanted:
            repeats = []
            report['scenarios'][name] = {'repeats': repeats}
            # Every scenario but `open` runs in a session one `open` started; the first of those starts the console.
            if name != 'open' and not opened:
                try:
                    h.open_session(first=h.console is None)
                    opened = True
                except NotRun as e:
                    report['scenarios'][name]['not_run'] = f'没能开启会话：{e}'
                    continue
            for i in range(1, args.repeats + 1):
                if name != 'open' and not opened:
                    try:
                        h.open_session(first=h.console is None)
                        opened = True
                    except NotRun as e:
                        repeats.append({'status': 'not run', 'notes': [f'没能重新开启会话：{e}']})
                        continue
                used = h.totals.get('requests', 0) + h.totals.get('router_requests', 0)
                if used + COST[name] > BUDGET:
                    repeats.append({'status': 'not run', 'notes': [f'预算：已用 {used} 次模型请求，再跑可能超过 {BUDGET}']})
                    continue
                log(f'{name} {i}/{args.repeats}')
                start = h.mark()
                h.events = []
                before = h.usage()
                try:
                    if name == 'open':
                        metrics, notes, _ = h.open_session(first=h.console is None)
                        opened = True
                        detail = {}
                    else:
                        metrics, notes, detail = getattr(h, 'scenario_' + name.replace('-', '_'))(i)
                    status = 'ran'
                except NotRun as e:
                    metrics, notes, detail, status = {}, [str(e)], {}, 'not run'
                    if not (h.live_state() or {}).get('on'):
                        h.close_pages()
                        opened = False
                except (OSError, RuntimeError) as e:
                    # The bar's page went away (the session ended under it): the next scenario opens a new one.
                    metrics, notes, detail, status = {}, [f'协作栏页面断开（会话中途结束）：{e}'], {}, 'not run'
                    state = h.live_state() or {}
                    if not state.get('on'):
                        h.close_pages()
                        opened = False
                finally:
                    for key, value in evidence.usage_delta(before, h.usage()).items():
                        h.totals[key] = h.totals.get(key, 0) + value
                notes = notes + h.events
                end = h.mark()
                found = problem_lines(h.log_slice(start, end))
                repeats.append({'status': status, 'metrics': metrics, 'notes': notes, 'problems': found, 'detail': detail})
                for line in found:
                    if line not in report['problems']:
                        report['problems'].append(line)
                log(f'{name} {i}: {status} {json.dumps(metrics, ensure_ascii=False)}')
            report['scenarios'][name]['median'] = evidence.summarize(repeats)
            if repeats and all(r['status'] == 'not run' for r in repeats):
                report['scenarios'][name]['not_run'] = '；'.join(dict.fromkeys(n for r in repeats for n in r['notes']))
    except NotRun as e:
        report['aborted'] = str(e)
        log(f'aborted: {e}')
    finally:
        # Each step runs whatever the one before it raised: the settings must come back and the report be written.
        def cleanup(step):
            try:
                step()
            except Exception as e:
                log(f'cleanup {step.__name__} failed: {e!r}')

        def end_session():
            h.end_session()
            time.sleep(2)

        def quit_fixture():
            if h.fixture and h.fixture.poll() is None:
                try:
                    h.tell_fixture('quit')
                    h.fixture.wait(timeout=10)
                except (OSError, subprocess.TimeoutExpired):
                    h.fixture.terminate()

        def read_logs():
            texts = h.log_slice(run_start, h.mark())
            h.keep_logs(texts)
            report['sessions'] = [evidence.fields(line['message'].splitlines()[0], 'live session summary:')
                                  for line in evidence.log_lines(texts['agentd']) if 'live session summary:' in line['message']]
            report['sessions'] += [evidence.fields(line['message'].splitlines()[0], 'collaboration ended:')
                                   for line in evidence.log_lines(texts['shell']) if 'collaboration ended:' in line['message']]
            # What came outside the repeats too: an open of their session, the teardown.
            for line in problem_lines(texts):
                if line not in report['problems']:
                    report['problems'].append(line)

        def write_report():
            report['finished'] = time.strftime('%Y-%m-%d %H:%M:%S %z')
            report['speech'] = h.speech
            (args.out / 'report.json').write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding='utf-8')
            (args.out / 'report.md').write_text(evidence.render(report, NAMES), encoding='utf-8')
            log(f'report in {args.out}')
        for step in (end_session, h.stop_console, quit_fixture, h.restore_settings, read_logs, write_report):
            cleanup(step)


if __name__ == '__main__':
    main()
