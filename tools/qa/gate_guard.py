#!/usr/bin/env python3
"""Claude Code Bash hook: blocks dev gate runs without named suites and packaging in sessions
(land.py and gate_daemon.py run those), queueing commands in the foreground and moves of main by hand. Exits 2 with one line
on stderr, else 0 silently.
"""
import json
from pathlib import Path
import re
import subprocess
import sys

# A script runs when its path starts a command, also in a shell's quoted -c argument, or follows an interpreter.
INTERPRETER = r'(?:\S*/)?(?:bash|sh|zsh|python3?(?:\.\d+)?|exec)\s+(?:-\S+\s+)*'
SHELL_ARGUMENT = r'(?:^|[\s;&|(/])(?:bash|sh|zsh)\s+(?:-\w+\s+)*'
RUNS = (r'(?:(?:^|[;&|(\n]|' + SHELL_ARGUMENT + r'["\'])\s*(?:\w+=\S*\s+)*(?:' + INTERPRETER + r')?|(?:^|\s)'
        + INTERPRETER + r')["\']?(?:\S*/)?{script}(?=$|[\s"\';&|)])')
OPENS_SHELL_ARGUMENT = re.compile(SHELL_ARGUMENT + '$')
# A heredoc body is data (a file, a commit message, a Python script) unless the command it feeds is a shell.
HEREDOC = re.compile(r'^([^\n]*?)<<-?\s*([\'"]?)(\w+)\2([^\n]*\n).*?^\s*\3[ \t]*$', re.M | re.S)
SHELL = re.compile(r'(?:^|[\s;&|(/])(?:bash|sh|zsh)(?=\s|$)')
# The rest of one command, over its continued lines.
REST = r'(?:\\\n|[^;&|\n])*'
DAEMON = 'python3 -I tools/qa/gate_daemon.py'
FAST = '想先自己验，后台跑 `python3 -I tools/qa/gate.py --profile fast --checkout "$PWD" --changed main`，结果 land.py 会接着用'
# unittest runs the modules of agentd in one process, one after the other. A pattern or -k that names less is fine.
SERIAL = re.compile(r'\bunittest\s+discover\b(?!' + REST + r'\s(?:-k|(?:-p|--pattern)[=\s]*["\']?(?!test_?\*\.py)[\w{$*]))')
RULES = [
    (re.compile(RUNS.format(script=r'gate\.py') + r'(?=' + REST + r'--profile(?:=|\s+)["\']?dev\b)(?!' + REST + r'\s--(?:only|no-cache)\b)'),
     f'合入前不自己跑整套 dev 档：land.py 会对叠好的提交跑，它的 PASS 就是结论。{FAST}，或加 `--only 套件名`；长任务开工查不稳定的测试才用 '
     '`--no-cache` 跑整套'),
    (re.compile(RUNS.format(script=r'(?:build_app\.sh|release/release\.py)')),
     f'打包 main 的最新提交用 `{DAEMON} pack`，这个提交要先通过全部检查；只在这台 Mac 上用的加 `--local`，不检查'),
    (re.compile(r'(?:^|[;&|(\n])\s*(?:\S*/)?ln\s+-\w*s[^;&|\n]*node_modules'),
     '不软链 node_modules：web-ci 的 npm ci 会顺着软链清空被链的那份；工作树里让它缺着，门禁会 npm ci，自己要用就 `python3 -I tools/platform/npm_ci.py web`'),
]
QUEUE_MESSAGE = '门禁和 GPU 锁要排队：用 Bash 的 run_in_background: true 跑，跑完会通知你；不要轮询，也不要前台等'
QUEUED = [
    re.compile(RUNS.format(script=r'gate\.py') + r'(?![^;&|\n]*\s(?:-h|--help)(?=[\s;&|)]|$))'),
    re.compile(RUNS.format(script=r'land\.py')),
    re.compile(RUNS.format(script=r'gpu-lock\.sh')),
    re.compile(RUNS.format(script=r'gate_daemon\.py') + r'["\']?\s+(?:-\S+\s+)*["\']?(?:night|pack)\b'),
]
# What may stand before the program of a command: `time git ...`, `timeout 60 git ...`, `{ git ...; }`.
WRAPPERS = r'(?:(?:\w+=\S*|[!{]|(?:\S*/)?(?:env|command|nohup|time|caffeinate|timeout\s+(?:-[ks]\s+\S+\s+|-(?![ks]\s)\S+\s+)*[^-\s]\S*))\s+(?:-\S+\s+)*)*'
GIT_MOVE = re.compile(r'(?:^|[;&|(\n]|\b(?:then|do|else)\s|' + SHELL_ARGUMENT + r'["\'])\s*' + WRAPPERS + r'(?:\S*/)?git'
                      r'((?:\s+-[Cc]\s+\S+|\s+-\S+)*)\s+(merge|pull|cherry-pick|rebase|revert|am|reset|checkout|switch|update-ref|push)(?=[\s;&|)]|$)([^;&|)\n]*)')
CD = re.compile(r'(?:^|[;&|(\n])\s*(?:(?:cd|pushd)\s+([^\s;&|)]+)|popd\b)')
PUSH_MESSAGE = 'GitHub 两个仓库都由 land.py 合入后自动推送（private/qa-tools/repo_sync.py push）：主仓库里有私有文件，手动推到公开仓库会全部泄露'
MOVE_MESSAGE = 'main 只由 land.py 移动：在工作树里提交后，后台跑 `python3 -I /Users/taijial/Endfield/tools/qa/land.py --checkout <工作树>`'


def unquoted(command):
    """command without comments and with the separators inside quotes blanked, except in a shell's -c argument and in $(."""
    out, quote, code, i = [], None, False, 0
    while i < len(command):
        c = command[i]
        if quote is None and c == '#' and (not out or out[-1] in ' \t\n;&|('):
            while i < len(command) and command[i] != '\n':
                i += 1
            continue
        escaped = c == '\\' and quote != "'" and i + 1 < len(command)
        if escaped:
            i += 1
            out.append(c)
            c = command[i]
        if quote is None and c in '\'"' and not escaped:
            quote, code = c, bool(OPENS_SHELL_ARGUMENT.search(''.join(out)))
        elif c == quote and not escaped:
            quote = None
        elif quote and not code and c in ';&|(\n' and not (c == '(' and quote == '"' and out[-1:] == ['$']):
            c = ' '
        out.append(c)
        i += 1
    return ''.join(out)


def moves_main(commands, cwd):
    """Whether a git command moves this repository's main: update-ref or push anywhere, the others in its main checkout."""
    for move in GIT_MOVE.finditer(commands):
        options, verb, rest = move.groups()
        words = [word.strip('"\'') for word in rest.split()]
        folder, steps = Path(cwd), []
        for step in CD.findall(commands[:move.start() + 1]):
            # popd and `cd -` go back.
            steps = [*steps, step] if step not in ('', '-') else steps[:-1]
        for step in [*steps, *re.findall(r'-C\s+(\S+)', options)]:
            folder /= Path(step.strip('"\'')).expanduser()
        if verb == 'push':
            names = [word for word in words if not word.startswith('-')]
            # A path or a file: URL; a remote's name never starts so.
            if not names or not re.match(r'[./~]|file:', names[0]):
                continue
            folder /= Path(names[0].removeprefix('file://')).expanduser()
            hit = any(name.split(':')[-1].lstrip('+') in ('main', 'refs/heads/main') for name in names[1:])
        elif verb == 'update-ref':
            hit = 'refs/heads/main' in words
        elif verb == 'reset':
            # Without a mode it may name files; HEAD alone moves nothing.
            hit = any(re.match(r'--(?:hard|soft|mixed|keep|merge)$', word) for word in words) and any(
                not word.startswith('-') and word not in ('HEAD', '@') for word in words)
        elif verb in ('checkout', 'switch'):
            hit = any(flag in ('-B', '-C', '--force-create') and name == 'main' for flag, name in zip(words, words[1:]))
        else:
            hit = not {'--abort', '--quit'} & set(words)
        if not hit:
            continue
        git = lambda *a: subprocess.run(['git', '-C', str(folder), *a], capture_output=True, text=True).stdout.split('\n')
        top, own, common = (git('rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir',
                                '--git-common-dir') + ['', ''])[:3]
        if not Path(top, 'tools/qa/land.py').is_file() or not top:
            continue
        if verb in ('push', 'update-ref') or own == common and git('branch', '--show-current')[0] == 'main':
            return True
    return False


def pushes_past_the_sync(commands):
    """Whether a git push names a GitHub address, or skips the pre-push hook, which refuses the public repository."""
    return any(verb == 'push' and ('github.com' in rest or '--no-verify' in rest.split()) for _, verb, rest in GIT_MOVE.findall(commands))


def main():
    hook = json.load(sys.stdin)
    tool_input = hook.get('tool_input') or {}
    command = tool_input.get('command') or ''
    command = HEREDOC.sub(lambda m: m[0] if SHELL.search(m[1]) else m[1] + m[4], command)
    commands = unquoted(command)
    for runs, message in RULES:
        if runs.search(commands):
            print(message, file=sys.stderr)
            return 2
    if tool_input.get('run_in_background') is not True and any(runs.search(commands) for runs in QUEUED):
        print(QUEUE_MESSAGE, file=sys.stderr)
        return 2
    if SERIAL.search(commands) and ('agentd/tests' in commands or str(hook.get('cwd')).endswith('agentd/tests')):
        print(f'整套 agentd 测试不要一个进程串行跑（要十几分钟，并行只要半分钟）。{FAST}；只跑几个文件就用 -p 写文件名', file=sys.stderr)
        return 2
    if pushes_past_the_sync(commands):
        print(PUSH_MESSAGE, file=sys.stderr)
        return 2
    if moves_main(commands, hook.get('cwd') or '.'):
        print(MOVE_MESSAGE, file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
