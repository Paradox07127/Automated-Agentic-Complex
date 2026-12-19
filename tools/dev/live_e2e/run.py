"""A real end-to-end run of screen collaboration: the dev console's shell, agentd and renderer, the realtime model the
`live_provider` setting names (Mini here), a target window this tool builds, requests typed into the real bar, and the
results read back from the logs, agentd's journal and the target's accessibility tree. See README.md.

Usage: python3 -I tools/dev/live_e2e/run.py --scenario <name>|all --repeats N --out DIR [--work DIR]
Run it under the gpu lock (tools/platform/gpu-lock.sh), on a desktop session; it starts and stops the dev console itself.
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
BUDGET = 150
# Model requests a scenario's repeat may take at most, checked against what is left of BUDGET before it starts.
COST = {'open': 0, 'ask': 3, 'act-one': 4, 'act-many': 24, 'stop': 10, 'dormant-wake': 4}
SCENARIOS = list(COST)
PROMPTS = {'ask': '这个窗口里有几个按钮？', 'act-one': '点击 Next', 'act-many': f'一直点击 Next，直到显示 Step {STEPS} of {STEPS}',
           'stop': '等等', 'wake': '现在显示第几步？'}
LABELS = json.loads((ROOT / 'protocol/i18n/zh-Hans/appMain.json').read_text(encoding='utf-8'))
BAR, ENTRY = LABELS['collaboration'], LABELS['liveEntry']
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
        self.notes = []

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
        return json.loads(result.stdout or '{}')

    def prepare_settings(self):
        """Mini, the front-window scope and the plug-ins collaboration needs in the console's config.json; agentd's
        blacklist in allow mode with only the fixture allowed, so nothing but it can be streamed or acted on. The files
        as they were go to the backup and come back in restore_settings."""
        self.backup.mkdir(parents=True, exist_ok=True, mode=0o700)
        for source in (CONFIG, BLACKLIST):
            target = self.backup / source.name
            if source.exists() and not target.exists():
                target.write_bytes(source.read_bytes())
                target.chmod(0o600)
        config = json.loads(CONFIG.read_text(encoding='utf-8'))
        config.update(live_provider=MODEL, live_scope='window')
        config['plugins'] = {**config.get('plugins', {}), 'screen_live': True, 'screen_reading': True, 'computer_use': True,
                             'screen_awareness': True}
        self._write(CONFIG, config)
        rules = json.loads(BLACKLIST.read_text(encoding='utf-8')) if BLACKLIST.exists() else {'schema': 1}
        rules.update(mode='allow', allow={'bundle_ids': [FIXTURE_BUNDLE], 'app_names': [], 'domains': []})
        self._write(BLACKLIST, rules)

    @staticmethod
    def _write(path, value):
        temporary = path.with_name(path.name + '.live-e2e')
        temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False), encoding='utf-8')
        temporary.chmod(0o600)
        temporary.replace(path)

    def restore_settings(self):
        for target in (CONFIG, BLACKLIST):
            saved = self.backup / target.name
            if saved.exists():
                temporary = target.with_name(target.name + '.live-e2e')
                temporary.write_bytes(saved.read_bytes())
                temporary.chmod(0o600)
                temporary.replace(target)
                saved.unlink()

    def start_fixture(self):
        self.ledger_path.unlink(missing_ok=True)
        self.fixture = subprocess.Popen([str(self.fixture_exe), str(STEPS), str(self.ledger_path)], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, text=True, encoding='utf-8')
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
        return [json.loads(line) for line in self.ledger_path.read_text(encoding='utf-8').splitlines() if line.strip()]

    def fixture_tree(self):
        return self.ax('tree', self.fixture.pid)

    def front_is_fixture(self):
        return self.ax('front').get('pid') == self.fixture.pid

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

    def live_state(self):
        try:
            token = json.loads((STATE / 'ui-runtime.json').read_text(encoding='utf-8'))['ui_token']
        except (OSError, ValueError, KeyError):
            return None
        status, body = http_json(AGENTD_PORT, 'GET', '/live/state', token=token)
        return body if status == 200 else None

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
        return {name: path.stat().st_size if path.exists() else 0 for name, path in LOGS.items()} | {'t': time.time()}

    def log_slice(self, start, end):
        texts = {}
        for name, path in LOGS.items():
            with path.open('rb') as f:
                f.seek(start[name])
                texts[name] = f.read(max(0, end[name] - start[name])).decode('utf-8', errors='replace')
        return texts

    def journal(self, since, until=None):
        path = STATE / 'agentd.sqlite'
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
      const s = document.querySelector('header span[role=status]');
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

    def submit(self, text):
        """Clicks the bar's input, types `text` and presses Enter, all as page input events; the Enter's time."""
        x, y = self.bar.evaluate("(() => { const r = document.querySelector('#request').getBoundingClientRect();"
                                 'return [r.x + r.width / 2, r.y + r.height / 2]; })()')
        self.bar.click(x, y)
        self.bar.type_text(text)
        typed = self.bar.evaluate("document.querySelector('#request').value")
        if typed != text:
            raise NotRun(f'输入事件没有进到协作栏的输入框（读到 {typed!r}）；需要人手动在栏里输入')
        enter = time.time()
        self.bar.key('Enter', 'Enter', 13, '\r')
        return enter

    def idle(self, seconds=300):
        """Until agentd's session has no request running for a second (a notice or a review waiting for the user counts as
        none); the state, or None when it is still busy after `seconds`."""
        calm = [None]

        def settled():
            state = self.live_state() or {}
            if not state.get('on'):
                raise NotRun(f'会话在场景中途结束了（ended={state.get("ended")}）')
            if state.get('phase') not in ('responding', 'transcribing', 'listening', 'waking'):
                calm[0] = calm[0] or time.time()
                return state if time.time() - calm[0] >= 1 else None
            calm[0] = None
            return None
        return wait(settled, seconds, 0.2)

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
        number = label.split(' ', 1)[0]
        before = self.mark()
        pick = time.time()
        page.key(number, f'Digit{number}', 48 + int(number), number)
        electron = self.electron_main()
        times, polls = {}, [0]

        def progressed():
            now = time.time()
            polls[0] += 1
            if 'bar' not in times:
                if self.attach_bar():
                    times['bar'] = now
            if 'bar' in times and 'ready' not in times and self.bar.evaluate("document.querySelector('#send').textContent !== ''"):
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
            notes.append('选完协作后目标窗口不在前台，已让它回到前台（用户此时要自己点一下目标窗口）')
            self.bring_fixture_front()
        self.session_usage = self.usage()
        return metrics, notes, before

    def one_request(self, name, text, timeout):
        """Types one request into the bar and waits until agentd finishes it; what every request scenario measures."""
        self.tell_fixture('reset')
        time.sleep(0.5)
        if not self.bring_fixture_front():
            raise NotRun('目标窗口没能留在前台')
        if not self.idle(60):
            raise NotRun('上一个请求 60 s 内没结束')
        usage = self.usage()
        enter = self.submit(text)
        self.idle(timeout)
        done = time.time()
        return enter, done, usage

    def finish(self, name, enter, done, usage, extra_wait=1.0):
        time.sleep(extra_wait)
        requests, audio = self.journal(enter - 1)
        record = evidence.status_after(self.record(), enter)
        ledger = self.ledger()
        tree = self.fixture_tree()
        delta = evidence.usage_delta(usage, self.usage())
        for key, value in delta.items():
            self.totals[key] = self.totals.get(key, 0) + value
        mine = [t for t in requests if t['started'] is not None and t['started'] >= enter - 1]
        timings = mine[0]['timings_ms'] if mine else {}
        fixed = set(BAR.values())
        metrics = {
            'enter_to_accepted_ms': evidence.first_status(record, enter, lambda r: r['text'] not in (BAR['sending'], '')),
            'enter_to_first_text_ms': evidence.first_status(record, enter, lambda r: r['text'] not in fixed and r['text'] != ''),
            'enter_to_first_audio_ms': evidence.ms(enter, next((a for a in audio if a >= enter), None)),
            'submit_to_first_frame': timings.get('submit_to_first_frame'),
            'request_to_first_token': timings.get('request_to_first_token'),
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
        metrics['answer_matches'] = bool(replies) and evidence.answer_matches(replies[-1], expected)
        notes = [f'回答：「{replies[-1] if replies else "（栏里没有回答）"}」；窗口实际有 {expected} 个按钮（不含标题栏三个圆钮）']
        return metrics, notes, detail

    def scenario_act_one(self, i):
        enter, done, usage = self.one_request('act-one', PROMPTS['act-one'], 120)
        metrics, detail, record, mine, ledger, tree = self.finish(f'act-one-{i}', enter, done, usage)
        presses = evidence.presses_between(ledger, enter)
        fixed = set(BAR.values())
        texts = [r for r in record if r['text'] and r['text'] not in fixed]
        first_press = presses[0]['t'] if presses else None
        announce = next((r for r in texts if first_press is None or r['t'] <= first_press), None)
        timings = mine[0]['timings_ms'] if mine else {}
        step = evidence.step_of(tree)
        metrics.update(enter_to_announce_ms=evidence.ms(enter, announce and announce['t']),
                       submit_to_first_action=timings.get('submit_to_first_action'),
                       enter_to_first_press_ms=evidence.ms(enter, first_press),
                       submit_to_verified=timings.get('submit_to_verified'),
                       enter_to_result_ms=evidence.ms(enter, texts[-1]['t'] if texts else None),
                       step_after=step and step[0], presses=len(presses), review_shown=any(r['review'] for r in record))
        notes = [f'栏里依次出现：{" → ".join(r["text"] for r in record if r["text"])}']
        return metrics, notes, detail

    def scenario_act_many(self, i):
        enter, done, usage = self.one_request('act-many', PROMPTS['act-many'], 420)
        metrics, detail, record, mine, ledger, tree = self.finish(f'act-many-{i}', enter, done, usage)
        presses = evidence.presses_between(ledger, enter)
        step = evidence.step_of(tree)
        fixed = set(BAR.values())
        texts = [r for r in record if r['text'] and r['text'] not in fixed]
        progress = [ms for t in mine for ms in t['progress_ms']]
        metrics.update(steps_verified=sum((t['end'] or {}).get('verified', 0) for t in mine), presses=len(presses),
                       step_after=step and step[0], progress_lines=len(progress),
                       progress_lines_shown=len({r['text'] for r in texts}),
                       total_ms=evidence.ms(enter, texts[-1]['t'] if texts else None),
                       review_shown=any(r['review'] for r in record))
        notes = [f'进度行（距提交 ms）：{progress}', f'栏里依次出现：{" → ".join(r["text"] for r in texts)}']
        if step and step[0] != STEPS:
            notes.append(f'停在 Step {step[0]} of {step[1]}')
        return metrics, notes, detail

    def scenario_stop(self, i):
        self.tell_fixture('reset')
        time.sleep(0.5)
        if not self.bring_fixture_front() or not self.idle(60):
            raise NotRun('目标窗口不在前台或上一个请求没结束')
        usage = self.usage()
        enter = self.submit(PROMPTS['act-many'])
        third = wait(lambda: len(evidence.presses_between(self.ledger(), enter, button='Next')) >= 3, 180, 0.02)
        if not third:
            metrics, detail, *_ = self.finish(f'stop-{i}', enter, time.time(), usage)
            raise NotRun(f'180 s 内没点到第三步，无法测「等等」：{detail["ledger"]}')
        stop = self.submit(PROMPTS['stop'])
        self.idle(120)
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
                       enter_to_accepted_ms=evidence.first_status(record, stop, lambda r: r['text'] not in (BAR['sending'], '')))
        notes = [f'「等等」时已点 {len(evidence.presses_between(ledger, enter, stop))} 次；栏里依次出现：'
                 f'{" → ".join(r["text"] for r in evidence.status_after(record, stop) if r["text"])}']
        return metrics, notes, detail

    def scenario_dormant_wake(self, i):
        if not self.idle(60):
            raise NotRun('上一个请求没结束')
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
        before_key = self.mark()
        key = time.time()
        self.bar.key('Shift', 'ShiftLeft', 16)

        def awake():
            state = self.live_state() or {}
            return state.get('on') and not state.get('dormant') and state.get('phase') != 'waking'
        woke = wait(awake, 30, 0.05)
        awake_at = time.time() if woke else None
        enter = self.submit(PROMPTS['wake'])
        self.idle(120)
        metrics, detail, record, *_ = self.finish(f'dormant-wake-{i}', enter, time.time(), usage)
        texts = self.log_slice(start, before_key)
        agentd = evidence.log_lines(texts['agentd'])
        shell = evidence.log_lines(texts['shell'])
        logged = evidence.first(agentd, 'live session dormant')
        accepted = evidence.first_status(record, enter, lambda r: r['text'] not in (BAR['sending'], ''))
        metrics = {k: metrics[k] for k in ('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results')}
        metrics.update(idle_to_dormant_s=round((logged or dormant_at) - idle_from, 1), dormant_logged=logged is not None,
                       frames_while_dormant=held_after.get('frames_received', 0) - held.get('frames_received', 0),
                       stream_starts_while_dormant=sum(1 for line in shell if line['t'] and line['t'] >= dormant_at
                                                       and line['message'].startswith('LIVE stream window=')),
                       key_to_awake_ms=evidence.ms(key, awake_at),
                       key_to_accepted_ms=evidence.ms(key, enter + accepted / 1000) if accepted is not None else None)
        notes = ['按键是协作栏页面里的一次 Shift 按下（不打字）；醒来后再输入一句请求']
        return metrics, notes, detail


def threading_drain(stream):
    import threading
    threading.Thread(target=lambda: [None for _ in stream], daemon=True).start()


REAL = ['开发控制台起的真外壳（Electron）、agentd、渲染器和 helper，当前检出的代码',
        '真实实时模型（live_provider 设为 gpt-realtime-2.1-mini），真实网络请求与计费',
        '外壳自己的轮盘打开路径（--open-desktop-command=ring，与快捷键同一个 open(ring)），轮盘页面里按数字键选「玩法」「协作」',
        '轮盘之后的协作入口、权限检查、首次说明框、会话开启、前台窗口范围的取帧、模型操作目标窗口（helper 的真实点击）',
        '协作栏页面：点输入框、输入文字、按回车，都是该页面收到的输入事件，走栏的真实提交、焦点交还和 /live/input',
        '读回：目标窗口自己的点击账本、外部进程经辅助功能读到的步数、agentd 日志、外壳日志、agentd.sqlite 的 live.step 记录、/live/state 用量']
BYPASSED = ['键盘鼠标没有经过系统窗口服务：输入通过 Chrome DevTools 协议直接发给外壳的页面（规则禁止合成系统输入），'
            '所以没有测到「用户点协作栏让它成为键盘窗口」这一步，协作栏一直不是键盘窗口，提交时也不走焦点交还的等待',
            '轮盘不是右键点角色打开的，而是外壳启动参数在启动后定时打开；所以每次「打开」都重启了外壳',
            '首次说明框用辅助功能按下「开始协作」（不是鼠标）',
            'agentd 的屏蔽名单临时改成「只读允许名单」，只允许测试窗口，防止看到或操作用户自己的窗口；结束后恢复原文件',
            '测试窗口是无 Dock 图标的辅助应用（accessory），由本工具拉到前台，用户的键盘焦点会被它抢走']


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--scenario', required=True, choices=SCENARIOS + ['all'])
    parser.add_argument('--repeats', type=int, default=1)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--work', type=Path, default=Path(os.environ.get('TMPDIR', '/tmp')) / 'live-e2e')
    args = parser.parse_args(argv)
    if sys.platform != 'darwin':
        sys.exit('live e2e: macOS only (the fixture is AppKit, the read-back is macOS accessibility)')
    if listening(INSTALLED_AGENTD_PORT) and AGENTD_PORT == INSTALLED_AGENTD_PORT:
        sys.exit('live e2e: refusing the installed app\'s port')
    args.out.mkdir(parents=True, exist_ok=True)
    args.work.mkdir(parents=True, exist_ok=True)
    wanted = SCENARIOS if args.scenario == 'all' else [args.scenario]
    h = Harness(args.out, args.work)
    commit = subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', '--short=12', 'HEAD'], text=True, encoding='utf-8').strip()
    report = {'started': time.strftime('%Y-%m-%d %H:%M:%S %z'), 'commit': commit, 'model': MODEL, 'scope': 'window',
              'real': REAL, 'bypassed': BYPASSED, 'scenarios': {}, 'totals': h.totals, 'problems': [], 'sessions': []}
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
                used = h.totals.get('requests', 0)
                if used + COST[name] > BUDGET:
                    repeats.append({'status': 'not run', 'notes': [f'预算：已用 {used} 次模型请求，再跑可能超过 {BUDGET}']})
                    continue
                log(f'{name} {i}/{args.repeats}')
                start = h.mark()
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
                except (OSError, RuntimeError) as e:
                    # The bar's page went away (the session ended under it): the next scenario opens a new one.
                    metrics, notes, detail, status = {}, [f'协作栏页面断开（会话中途结束）：{e}'], {}, 'not run'
                    state = h.live_state() or {}
                    if not state.get('on'):
                        h.close_pages()
                        opened = False
                end = h.mark()
                texts = h.log_slice(start, end)
                # A traceback's lines follow its line: its last one names the error.
                found = [f'{n}: {line["message"].splitlines()[0][:200]}' + (f' … {line["message"].splitlines()[-1][-160:]}'
                                                                             if '\n' in line['message'] else '')
                         for n in ('agentd', 'shell') for line in evidence.problems(evidence.log_lines(texts[n]))]
                found += [f'electron: {line[:300]}' for line in evidence.raw_problems(texts['electron'])]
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
        h.end_session()
        time.sleep(2)
        h.stop_console()
        if h.fixture and h.fixture.poll() is None:
            h.tell_fixture('quit')
            try:
                h.fixture.wait(timeout=10)
            except subprocess.TimeoutExpired:
                h.fixture.terminate()
        h.restore_settings()
        texts = h.log_slice(run_start, h.mark())
        report['sessions'] = [evidence.fields(line['message'].splitlines()[0], 'live session summary:')
                              for line in evidence.log_lines(texts['agentd']) if 'live session summary:' in line['message']]
        report['sessions'] += [evidence.fields(line['message'].splitlines()[0], 'collaboration ended:')
                               for line in evidence.log_lines(texts['shell']) if 'collaboration ended:' in line['message']]
        report['finished'] = time.strftime('%Y-%m-%d %H:%M:%S %z')
        (args.out / 'report.json').write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding='utf-8')
        (args.out / 'report.md').write_text(evidence.render(report, NAMES), encoding='utf-8')
        log(f'report in {args.out}')


if __name__ == '__main__':
    main()
