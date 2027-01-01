"""life.py on the Windows build host: the same tasks and checks on Explorer, Calculator, Chrome and a small editor window.

Run it in the signed-in user's console session. Its support directory is its own; the user's installed app is only read,
for the exclusion list.
"""
import ctypes
import json
import os
from pathlib import Path
import re
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import life  # noqa: E402
import run  # noqa: E402
from run import AGENTD_PORT, NotRun, wait  # noqa: E402
import windows  # noqa: E402

CALCULATOR = 'calculatorapp.exe'
# Folder in Windows PowerShell 5's .NET Framework that holds UI Automation's assemblies.
WPF = r'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF'
REFERENCES = ['System.Windows.Forms', 'System.Drawing', 'System.Web.Extensions', 'System.Core',
              *(f'{WPF}\\{name}.dll' for name in ('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'))]
CONTINUOUS, SYSTEM_REQUIRED, DISPLAY_REQUIRED = 0x80000000, 1, 2


class WindowsLife(life.Life, run.WindowsHarness):
    calculator_app = CALCULATOR
    chrome_path = r'C:\Program Files\Google\Chrome\Application\chrome.exe'

    def build(self):
        self.build_dir.mkdir(parents=True, exist_ok=True)
        for source, exe in (('desk', 'desk.exe'), ('editor', 'Editor.exe')):
            (self.build_dir / exe).unlink(missing_ok=True)
            done = subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command',
                                   windows.build_command(HERE / f'fixture/{source}.cs', self.build_dir / exe, REFERENCES)],
                                  capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300)
            if done.returncode or not (self.build_dir / exe).exists():
                raise NotRun(f'{source}.cs 编译失败：{(done.stdout + done.stderr).strip()[-800:]}')

    def prepare_settings(self):
        self.state.mkdir(parents=True, exist_ok=True)
        config = json.loads(self.config_path.read_text(encoding='utf-8')) if self.config_path.exists() else None
        config = windows.config(config, str(run.ROOT), str(self.support), os.environ['AGENTD_PYTHON'], AGENTD_PORT, self.model)
        self._write(self.config_path, {**config, 'live_scope': 'display', 'guide_seen': [*config['guide_seen'], 'live_consent_chatgpt']})
        # agentd adds the defaults this list does not name.
        self.hide_theirs({'schema': 1}, Path(os.environ['LOCALAPPDATA']))

    def calculators(self):
        return {int(pid) for pid, name in self.desk('apps')['apps'].items() if name == CALCULATOR}

    def quiet(self):
        super().quiet()
        self.calculators_before = self.calculators()

    def clear_desk(self):
        """She may open a Calculator of her own, which the next repeat would take for the user's."""
        super().clear_desk()
        if self.enter and any(s['stage'] == 'receipt' and s['op'] == 'open' and s['sent'] for t in self.journal(self.enter - 1)[0] for s in t['steps']):
            for pid in self.calculators() - self.calculators_before:
                self.end(pid)

    def launch(self, app, box, file='-', *options):
        if app == life.PREVIEW:
            return self.pdf(file, box)
        if self.calculators():
            raise NotRun('用户开着自己的计算器')
        subprocess.run(['cmd', '/c', 'start', '', 'calculator:'], check=True)
        pid = wait(lambda: next(iter(self.calculators()), None), 20, 0.3)
        if not pid:
            raise NotRun('计算器 20 s 内没打开')
        self.pids.append(pid)
        return self.show(pid, box)

    def pdf(self, file, box):
        child = subprocess.Popen([self.chrome_path, f'--user-data-dir={windows.new_profile(self.folder / "chrome")}', '--no-first-run', '--no-default-browser-check',
                                  file.as_uri()], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.pids.append(child.pid)
        return self.show(child.pid, box)

    def textedit(self, text='', box=(240, 130, 720, 560), selected=()):
        self.file = self.folder / '文稿.txt'
        self.file.write_bytes(text.encode('utf-8'))
        child = subprocess.Popen([str(self.build_dir / 'Editor.exe'), str(self.file), *map(str, selected)])
        self.pids.append(child.pid)
        self.doc = self.show(child.pid, box)
        return self.doc

    def saved_text(self):
        return self.file.read_text(encoding='utf-8')

    def document(self):
        return [self.saved_text()]

    def set_pay_stopped_her(self):
        raise NotRun('Windows 上用的是只有文字的测试角色，桌面上没有她的身体可以移过去')

    def set_polite(self):
        crlf = [part.replace('\n', '\r\n') for part in life.RUDE]
        self.textedit(''.join(life.RUDE), selected=(len(crlf[0]), len(crlf[1])))

    def got_split_bill(self):
        self.read = [text for text in self.desk('read', *self.calculator)['texts'] if text.startswith('Display is')]
        return '' if self.read == ['Display is 84.92'] else '计算器上没有 84.92'

    def got_switch_app(self):
        front = self.desk('front')
        # A window just restored may not have its app's own process in it yet.
        self.read = CALCULATOR if front['bundle'] == 'applicationframehost.exe' and front['title'] == 'Calculator' else front['bundle']
        return '' if self.read == CALCULATOR else '计算器不在前台'

    def got_pdf_page(self):
        texts = self.desk('read', *self.preview)['texts']
        found = [after for name, after in zip(texts, texts[1:]) if name == 'Page number' and re.fullmatch(r'\d+', after)]
        self.read = found and found[0]
        return '' if self.read == '5' else f'在第 {self.read} 页'

    @staticmethod
    def open_folder(folder):
        subprocess.run(['explorer.exe', str(folder)])  # it exits 1 when it did open the folder

    def finder_pid(self):
        user32, pid = ctypes.WinDLL('user32'), ctypes.c_ulong(0)
        user32.GetShellWindow.restype = ctypes.c_void_p
        user32.GetWindowThreadProcessId(ctypes.c_void_p(user32.GetShellWindow()), ctypes.byref(pid))
        return pid.value

    @staticmethod
    def end(pid):
        subprocess.run(['taskkill', '/T', '/F', '/PID', str(pid)], capture_output=True)

    def shell_pids(self):
        return [int(pid) for pid, name in self.desk('apps')['apps'].items() if name == 'electron.exe']

    def occupy(self):
        ctypes.WinDLL('kernel32').SetThreadExecutionState(ctypes.c_uint(CONTINUOUS | SYSTEM_REQUIRED | DISPLAY_REQUIRED))

    def leave(self):
        """The request ends with this process."""


if __name__ == '__main__':
    parser = life.arguments(__doc__)
    parser.add_argument('--support', type=Path, required=True)
    args = parser.parse_args()
    run.check_isolated(args.support, args.support / 'agentd', [], platform=sys.platform)
    life.main(args, WindowsLife, args.support, 0)
