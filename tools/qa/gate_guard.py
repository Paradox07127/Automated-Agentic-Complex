#!/usr/bin/env python3
"""Claude Code Bash hook.

PreToolUse: blocks commit/release/host gate runs and packaging in sessions. Those run only through
tools/qa/gate_daemon.py (one runner for main, packs from the green commit). Exits 2 with one line on stderr for a
blocked command, else 0 silently. Commands that queue (gate.py, gpu-lock.sh, gate_daemon.py pack/release/wait) must
also run with run_in_background: true.
PostToolUse: after a command fast-forwards the main checkout's main, appends the session and the commits to
.local/gate-daemon/landed.jsonl and tells the session to run gate_daemon.py wait on them.
"""
import json
from pathlib import Path
import re
import subprocess
import sys
import time

# A script runs when its path starts a command (after ; & | ( or env assignments) or follows an interpreter.
INTERPRETER = r'(?:\S*/)?(?:bash|sh|zsh|python3?(?:\.\d+)?|exec)\s+(?:-\S+\s+)*'
RUNS = (r'(?:(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*(?:' + INTERPRETER + r')?|(?:^|\s)' + INTERPRETER + r')'
        r'["\']?(?:\S*/)?{script}(?=$|[\s"\';&|)])')
# A heredoc body is data (a file, a commit message, a Python script) unless the command it feeds is a shell.
HEREDOC = re.compile(r'^([^\n]*?)<<-?\s*([\'"]?)(\w+)\2([^\n]*\n).*?^\s*\3[ \t]*$', re.M | re.S)
SHELL = re.compile(r'(?:^|[\s;&|(/])(?:bash|sh|zsh)(?=\s|$)')
DAEMON = 'python3 -I tools/qa/gate_daemon.py'
RULES = [
    (re.compile(RUNS.format(script=r'gate\.py')), re.compile(r'--profile(?:=|\s+)["\']?(?:commit|release|host)\b'),
     f'commit/release/host 门禁只由执行器跑：合入 main 后用 `{DAEMON} ensure` 和 `{DAEMON} status` 看结果，发包或阶段收尾用 `{DAEMON} release`'),
    (re.compile(RUNS.format(script=r'Tests/gate\.sh')), None,
     f'app/Tests/gate.sh 只由执行器跑：用 `{DAEMON} ensure` 和 `{DAEMON} status`'),
    (re.compile(RUNS.format(script=r'mac_gate\.sh')), None,
     f'mac_gate.sh 只由执行器跑：用 `{DAEMON} ensure` 和 `{DAEMON} status`'),
    (re.compile(RUNS.format(script=r'build_app\.sh')), None,
     f'打包只取最近一次全绿的提交：用 `{DAEMON} pack`'),
    (re.compile(RUNS.format(script=r'release/release\.py')), None,
     f'打包只取最近一次全绿的提交：用 `{DAEMON} pack`'),
]
QUEUE_MESSAGE = '门禁和 GPU 锁要排队：用 Bash 的 run_in_background: true 跑，跑完会通知你；不要轮询，也不要前台等'
# (runs, unless): a foreground run queues unless `unless` matches.
QUEUED = [
    (re.compile(RUNS.format(script=r'gate\.py')), re.compile(r'--dry-run|--list')),
    (re.compile(RUNS.format(script=r'gpu-lock\.sh')), None),
    (re.compile(RUNS.format(script=r'gate_daemon\.py') + r'["\']?\s+(?:-\S+\s+)*["\']?(?:pack|release|wait)\b'), None),
]
FAST_FORWARD = re.compile(r'\bgit\b[^;&|\n]*\smerge\b[^;&|\n]*--ff-only')
# Seconds since main's newest reflog entry within which it is this command's fast-forward.
LANDED_S = 60


def git(cwd, *args):
    done = subprocess.run(['git', '-C', str(cwd), *args], capture_output=True, text=True)
    return done.stdout.strip() if done.returncode == 0 else None


def landed(hook):
    if not FAST_FORWARD.search((hook.get('tool_input') or {}).get('command') or ''):
        return 0
    common = git(hook.get('cwd') or '.', 'rev-parse', '--path-format=absolute', '--git-common-dir')
    root = Path(common).parent if common else None
    entry = root and git(root, 'reflog', '-1', '--date=unix', '--format=%gd%x00%gs', 'refs/heads/main')
    if not entry:
        return 0
    selector, subject = entry.split('\0', 1)
    if 'Fast-forward' not in subject or time.time() - int(selector.rsplit('{', 1)[1].rstrip('}')) > LANDED_S:
        return 0
    base, tip = git(root, 'rev-parse', 'refs/heads/main@{1}'), git(root, 'rev-parse', 'refs/heads/main')
    commits = git(root, 'rev-list', f'{base}..{tip}').split()
    state = root / '.local/gate-daemon'
    state.mkdir(parents=True, exist_ok=True)
    with open(state / 'landed.jsonl', 'a') as f:
        f.write(json.dumps(dict(at=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), session=hook.get('session_id'),
                                cwd=hook.get('cwd'), base=base, tip=tip, commits=commits)) + '\n')
    context = (f'main 已快进到 {tip[:12]}（{len(commits)} 个提交）。现在用 Bash 的 run_in_background: true 跑 '
               f'`python3 -I tools/qa/gate_daemon.py wait {base[:12]}..{tip[:12]}`：执行器的 commit 档对这些提交有结论时'
               f'它退出并唤醒你。退出码 0 是通过；1 是你的提交弄红了 main（REVERTED 表示已被回退），按输出从 main 开新工作树修好再合入；'
               f'2 是别处的红挡着；3 是执行器停了。不要轮询。')
    print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='PostToolUse', additionalContext=context))))
    return 0


def main():
    hook = json.load(sys.stdin)
    if hook.get('hook_event_name') == 'PostToolUse':
        return landed(hook)
    tool_input = hook.get('tool_input') or {}
    command = tool_input.get('command') or ''
    command = HEREDOC.sub(lambda m: m[0] if SHELL.search(m[1]) else m[1] + m[4], command)
    for runs, also, message in RULES:
        if not runs.search(command) or (also and not also.search(command)):
            continue
        print(message, file=sys.stderr)
        return 2
    if tool_input.get('run_in_background') is not True:
        for runs, unless in QUEUED:
            if runs.search(command) and not (unless and unless.search(command)):
                print(QUEUE_MESSAGE, file=sys.stderr)
                return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
