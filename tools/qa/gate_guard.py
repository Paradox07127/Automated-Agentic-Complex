#!/usr/bin/env python3
"""Claude Code Bash hook.

PreToolUse: blocks commit/release gate runs and packaging in sessions. Those run only through
tools/qa/gate_daemon.py (one runner for main, packs from the green commit). Exits 2 with one line on stderr for a
blocked command, else 0 silently. Commands that queue (gate.py, land.py, gpu-lock.sh, gate_daemon.py
pack/release/wait) must also run with run_in_background: true.
PostToolUse: after a git merge or update-ref by which this session moved main (the record tools/qa/main_moved.py
appends to .local/gate-daemon/landed.jsonl), tells the session to run gate_daemon.py wait on those commits.
"""
import calendar
import json
from pathlib import Path
import re
import subprocess
import sys
import time

# A script runs when its path starts a command (after ; & | ( or env assignments, or as a shell's quoted -c argument)
# or follows an interpreter. Separators inside other quoted text are blanked out first (see unquoted).
INTERPRETER = r'(?:\S*/)?(?:bash|sh|zsh|python3?(?:\.\d+)?|exec)\s+(?:-\S+\s+)*'
SHELL_ARGUMENT = r'(?:^|[\s;&|(/])(?:bash|sh|zsh)\s+(?:-\w+\s+)*'
RUNS = (r'(?:(?:^|[;&|(\n]|' + SHELL_ARGUMENT + r'["\'])\s*(?:\w+=\S*\s+)*(?:' + INTERPRETER + r')?|(?:^|\s)'
        + INTERPRETER + r')["\']?(?:\S*/)?{script}(?=$|[\s"\';&|)])')
OPENS_SHELL_ARGUMENT = re.compile(SHELL_ARGUMENT + '$')
# A heredoc body is data (a file, a commit message, a Python script) unless the command it feeds is a shell.
HEREDOC = re.compile(r'^([^\n]*?)<<-?\s*([\'"]?)(\w+)\2([^\n]*\n).*?^\s*\3[ \t]*$', re.M | re.S)
SHELL = re.compile(r'(?:^|[\s;&|(/])(?:bash|sh|zsh)(?=\s|$)')
DAEMON = 'python3 -I tools/qa/gate_daemon.py'
RULES = [
    (re.compile(RUNS.format(script=r'gate\.py')), re.compile(r'--profile(?:=|\s+)["\']?(?:commit|release)\b'),
     f'commit/release 门禁只由执行器跑：合入 main 后用 `{DAEMON} ensure` 和 `{DAEMON} status` 看结果，发包或阶段收尾用 `{DAEMON} release`'),
    (re.compile(RUNS.format(script=r'build_app\.sh')), None,
     f'打包只取最近一次全绿的提交：用 `{DAEMON} pack`'),
    (re.compile(RUNS.format(script=r'release/release\.py')), None,
     f'打包只取最近一次全绿的提交：用 `{DAEMON} pack`'),
    (re.compile(r'(?:^|[;&|(\n])\s*(?:\S*/)?ln\s+-\w*s[^;&|\n]*node_modules'), None,
     '不软链 node_modules：web-ci 的 npm ci 会顺着软链清空被链的那份；工作树里让它缺着，门禁会 npm ci，自己要用就 `npm --prefix web ci --ignore-scripts --prefer-offline`'),
]
QUEUE_MESSAGE = '门禁和 GPU 锁要排队：用 Bash 的 run_in_background: true 跑，跑完会通知你；不要轮询，也不要前台等'
# A foreground run of these queues.
QUEUED = [
    re.compile(RUNS.format(script=r'gate\.py') + r'(?![^;&|\n]*\s(?:-h|--help)(?=[\s;&|)]|$))'),
    re.compile(RUNS.format(script=r'land\.py')),
    re.compile(RUNS.format(script=r'gpu-lock\.sh')),
    re.compile(RUNS.format(script=r'gate_daemon\.py') + r'["\']?\s+(?:-\S+\s+)*["\']?(?:pack|release|wait)\b'),
]
MOVES_MAIN = re.compile(r'\bgit\b[^;&|\n]*\s(?:merge|update-ref)(?=\s|$)')
FF_MERGE = re.compile(r'\bgit((?:\s+-C\s+\S+)?)[^;&|\n]*?\smerge\s[^;&|\n]*--ff-only[^;&|\n]*?\s([^\s;&|)-][^\s;&|)]*)\s*(?=$|[;&|)\n])')


def unquoted(command):
    """command with ; & | ( and newlines inside quotes made spaces, but in a shell's -c argument and in "$(", and
    without comments, whose quote characters quote nothing."""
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


def unpassed_merge(command, cwd):
    """The block message for a fast-forward of main to a commit without a dev receipt that is PASS in any worktree of
    the repository; None for any other command."""
    for match in FF_MERGE.finditer(command):
        where = match[1].split()[-1] if match[1] else cwd
        git = lambda *a: subprocess.run(['git', '-C', where, *a], capture_output=True, text=True)
        top = git('rev-parse', '--show-toplevel').stdout.strip()
        # Only a repository with this gate has dev receipts to ask for.
        if not top or not Path(top, 'tools/qa/suites.json').is_file():
            continue
        tip = git('rev-parse', '--verify', '-q', f'{match[2]}^{{commit}}').stdout.strip()
        if git('branch', '--show-current').stdout.strip() != 'main' or not tip:
            continue
        # Most worktrees link .local/gate-receipts to one shared store.
        stores = {Path(line[9:], '.local/gate-receipts/dev').resolve()
                  for line in git('worktree', 'list', '--porcelain').stdout.splitlines() if line.startswith('worktree ')}
        for store in stores:
            # gate-receipt.json copies a per-run receipt; gate.py writes and prunes the others while this reads them.
            for path in store.glob('*.json'):
                if path.name == 'gate-receipt.json':
                    continue
                try:
                    receipt = json.loads(path.read_text(encoding='utf-8'))
                except (OSError, ValueError):
                    continue
                if receipt.get('head') == tip and receipt.get('result') == 'PASS':
                    break
            else:
                continue
            break
        else:
            return (f'{tip[:12]} 还没有 dev 档 GATE PASS 回执（各工作树的 .local/gate-receipts/dev/）：'
                    f'先在后台跑 dev 档到 GATE PASS，单独确认后再快进 main')
    return None
# Seconds within which this session's newest record in landed.jsonl is this command's move of main.
LANDED_S = 60


def landed(hook):
    if not MOVES_MAIN.search((hook.get('tool_input') or {}).get('command') or ''):
        return 0
    common = subprocess.run(['git', '-C', hook.get('cwd') or '.', 'rev-parse', '--path-format=absolute',
                             '--git-common-dir'], capture_output=True, text=True)
    path = Path(common.stdout.strip()).parent / '.local/gate-daemon/landed.jsonl'
    if common.returncode or not path.is_file():
        return 0
    mine = [json.loads(line) for line in path.read_text(encoding='utf-8').split('\n')[:-1] if f'"{hook.get("session_id")}"' in line]
    if not mine or time.time() - calendar.timegm(time.strptime(mine[-1]['at'], '%Y-%m-%dT%H:%M:%SZ')) > LANDED_S:
        return 0
    base, tip, count = mine[-1]['base'], mine[-1]['tip'], len(mine[-1]['commits'])
    context = (f'main 已前进到 {tip[:12]}（{count} 个提交）。现在用 Bash 的 run_in_background: true 跑 '
               f'`python3 -I tools/qa/gate_daemon.py wait {base[:12]}..{tip[:12]}`：执行器的 commit 档对这些提交有结论时'
               f'它退出并唤醒你。退出码 0 是通过；1 是合入后有套件变红，输出里有日志路径和自 green 起的提交，读日志直接修；'
               f'2 是这些套件合入前就红；3 是执行器停了；4 是参数不成立（main 上没有可等的提交）。不要轮询。')
    print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='PostToolUse', additionalContext=context))))
    return 0


def main():
    hook = json.load(sys.stdin)
    if hook.get('hook_event_name') == 'PostToolUse':
        return landed(hook)
    tool_input = hook.get('tool_input') or {}
    command = tool_input.get('command') or ''
    command = HEREDOC.sub(lambda m: m[0] if SHELL.search(m[1]) else m[1] + m[4], command)
    commands = unquoted(command)
    for runs, also, message in RULES:
        if not runs.search(commands) or (also and not also.search(command)):
            continue
        print(message, file=sys.stderr)
        return 2
    if tool_input.get('run_in_background') is not True and any(runs.search(commands) for runs in QUEUED):
        print(QUEUE_MESSAGE, file=sys.stderr)
        return 2
    message = unpassed_merge(command, hook.get('cwd') or '.')
    if message is not None:
        print(message, file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
