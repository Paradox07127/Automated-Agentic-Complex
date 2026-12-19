"""Runs the live end-to-end tool (run.py) on the Windows build host, in the logged-on user's console session through
winhost's W0 executor, and fetches its report.

Usage, on the Mac, after private/remote/winhost.py sync, build --target web and build --target electron for the same task:
  python3 -I tools/dev/live_e2e/winrun.py --scenario <name>|all [--repeats N] --out DIR [--task T] [--wait-for-key S]
      [--timeout S]

On the host run.py runs with the host python in <task>\\src, agentd's python as winhost's test makes it (AGENTD_PYTHON)
and the built web pages copied to src\\web\\dist as run --electron copies them; its work goes to <task>\\e2e-work, its
report to <task>\\e2e-out, which comes back as DIR/e2e-out-<random>/e2e-out, a new directory each run. The shell's support directory is
<root>\\shared\\live-e2e-support: kept across runs and tasks (winhost clean leaves it), so the model key saved once in
its settings serves every later run. The last line is one JSON object; exit 0 when run.py exited 0, left no process
or scheduled task behind and its report came back, 1 otherwise, 69 when the host is unreachable.
"""
import argparse
import json
import ntpath
from pathlib import Path
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / 'private/remote'))
import run  # noqa: E402
import windows  # noqa: E402
import winhost  # noqa: E402

TASK = 'live-e2e'
SUPPORT = 'live-e2e-support'
IMAGES = (*winhost.LEFT_IMAGES, windows.FIXTURE_EXE)


def places(host, task):
    """The task's remote paths, with the run's support directory (shared), report, work and temporary directories."""
    at = winhost.places(host, task)
    join = lambda *parts: winhost.remote_path(host, ntpath.join(*parts))  # noqa: E731
    return dict(at, support=join(at['shared'], SUPPORT), report=join(at['task'], 'e2e-out'), work=join(at['task'], 'e2e-work'),
                tmp=join(at['task'], 'tmp'))


def run_lines(host, task, locks, scenario, repeats, wait_for_key):
    """The .bat lines, for the console session, that run run.py on the task checkout and keep its exit code."""
    at = places(host, task)
    web, dist = winhost.remote_path(host, ntpath.join(at['out'], 'web')), winhost.remote_path(host, ntpath.join(at['src'], 'web', 'dist'))
    wait = f' --wait-for-key {int(wait_for_key)}' if wait_for_key else ''
    return [*winhost.enter(host, at['task']),
            f'if not exist "{ntpath.join(at["task"], winhost.MARKER)}" (echo winhost: {at["task"]} is not a winhost task & exit /b 1)',
            f'if not exist "{at["tmp"]}\\" mkdir "{at["tmp"]}"', f'set "TEMP={at["tmp"]}"', f'set "TMP={at["tmp"]}"',
            f'if exist "{at["report"]}\\" rmdir /s /q "{at["report"]}"',
            *winhost.enter(host, at['src']), 'set "PYTHONUTF8=1"', *winhost.agentd_python_lines(host, task, locks),
            f'set "PATH={ntpath.dirname(winhost.tool(host, "git"))};%PATH%"',
            # The shell serves <src>\web\dist; build --target web writes <out>\web.
            f'if not exist "{web}\\" (echo winrun: build --target web first & exit /b 1)',
            f'if exist "{dist}\\" rmdir /s /q "{dist}"',
            f'if exist "{dist}\\" (echo winrun: cannot clear {dist} & exit /b 1)',
            f'xcopy /e /i /q /y "{web}" "{dist}" >nul || (echo winrun: web copy failed & exit /b 1)',
            f'"{winhost.tool(host, "python")}" -I -X utf8 tools\\dev\\live_e2e\\run.py --scenario {scenario} --repeats {int(repeats)} '
            f'--out "{at["report"]}" --work "{at["work"]}" --support "{at["support"]}"{wait}',
            'set "RC=%ERRORLEVEL%"',
            'echo exit=%RC%',
            # The shell's children get a moment to follow it.
            'ping -n 3 127.0.0.1 >nul',
            'exit /b %RC%']


def session_lines(host, task, bat, timeout):
    """winhost's console-session lines for bat, with left= of the task's processes, the fixture too."""
    lines = winhost.interactive_lines(host, bat, timeout)
    return [*lines[:-1], winhost.left_line(winhost.places(host, task), IMAGES), lines[-1]]


def summary(report):
    """What the report says in one line: why it stopped, and each scenario's repeats' results or why it did not run."""
    scenarios = {name: s.get('not_run') or [r.get('status') for r in s.get('repeats', [])]
                 for name, s in report.get('scenarios', {}).items()}
    return dict(aborted=report.get('aborted'), scenarios=scenarios, requests=report.get('totals', {}).get('requests', 0))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--host-config', type=Path, default=winhost.HOST_CONFIG)
    parser.add_argument('--checkout', type=Path, default=ROOT)
    parser.add_argument('--task', default=TASK)
    parser.add_argument('--scenario', required=True, choices=run.SCENARIOS + ['all'])
    parser.add_argument('--repeats', type=int, default=1)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--wait-for-key', type=int, default=0)
    parser.add_argument('--timeout', type=int, default=3600)
    args = parser.parse_args(argv)
    try:
        host = winhost.load_host(args.host_config)
        task = winhost.task_name(args.task)
        at = places(host, task)
        locks = winhost.agentd_locks(args.checkout.resolve())
    except winhost.HostError as error:
        print(f'winrun: {error}', file=sys.stderr)
        return winhost.finish(dict(ok=False, error=str(error)), 2)
    code, output, bat = winhost.upload(host, f'{task}-livee2e-run',
                                       run_lines(host, task, locks, args.scenario, args.repeats, args.wait_for_key))
    if not code:
        code, output = winhost.remote(host, f'{task}-livee2e', session_lines(host, task, bat, args.timeout), args.timeout + 120)
    print(output.rstrip())
    if code == winhost.UNREACHABLE and not winhost.no_session(output):
        return winhost.finish(dict(task=task, ok=False, error='host unreachable'), winhost.UNREACHABLE)
    if winhost.no_session(output):
        return winhost.finish(dict(task=task, ok=False, error='no user is logged on at the host console; winhost does not log on'), 1)
    found = winhost.fields(output)
    args.out.mkdir(parents=True, exist_ok=True)
    into = Path(tempfile.mkdtemp(dir=args.out, prefix='e2e-out-'))
    got = winhost.run(['scp', *winhost.SSH_OPTIONS, '-q', '-r', f'{host["ssh"]}:{winhost.forward(at["report"])}', str(into)], 1800)
    fetched = into / ntpath.basename(at['report'])
    report = fetched / 'report.json'
    result = dict(task=task, exit=found.get('exit'), left=found.get('left'), left_tasks=found.get('left_tasks'),
                  fetched=str(fetched) if got.returncode == 0 else None, support=at['support'])
    if got.returncode == 0 and report.is_file():
        result.update(summary(json.loads(report.read_text(encoding='utf-8'))))
    result['ok'] = ok = (code == 0 and found.get('exit') == '0' and found.get('left') == '0' and found.get('left_tasks') == '0'
                         and got.returncode == 0 and report.is_file())
    return winhost.finish(result, 0 if ok else 1)


if __name__ == '__main__':
    sys.exit(main())
