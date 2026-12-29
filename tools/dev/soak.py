#!/usr/bin/env python3
"""Measure Agentic Complex for eight hours in a temporary support directory.

python3 -I tools/dev/soak.py --app "Agentic Complex.app" --interval-minutes 10 --out soak.jsonl
On Windows pass the installed or staged Agentic Complex.exe. The run copies
two drawable characters from --library. Only --allow-model-calls asks for chat.

macOS uses ps, proc_pidpath, proc_pid_rusage (physical footprint and Mach ticks),
mach_timebase_info and proc_pidinfo (threads and open descriptors). Windows uses
PowerShell Get-CimInstance Win32_Process (tree, private bytes, CPU time, threads),
OpenProcess, NtQueryInformationProcess and CloseHandle (File handles).
Live E2E stops a new macOS session with SIGTERM, then killpg(SIGKILL) on timeout.
Windows uses CREATE_NEW_PROCESS_GROUP, Browser.close and taskkill /T /F on timeout.
"""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import ctypes as C
import http.client
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import statistics
import struct
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE / 'live_e2e'), str(HERE.parent / 'qa')]
import run as live  # noqa: E402
import artifact_smoke as packaged  # noqa: E402

WINDOWS = sys.platform == 'win32'
PROBLEM = re.compile(r'\b(error|failed|critical|fatal|traceback|panic|crash|backoff|timed out|exit child)\b', re.I)


def mac_processes(root, smoke):
    lib = C.CDLL(None, use_errno=True)
    base = (C.c_uint32 * 2)()
    lib.mach_timebase_info(base)
    for pid in [root] if smoke else live.tree_pids(root):
        # rusage_info_v0: UUID, user/system Mach ticks, wakeups, pageins, wired, resident, footprint, start, exit.
        usage = (C.c_uint64 * 12)()
        task = (C.c_int32 * 24)()  # proc_taskinfo: six uint64s then twelve int32s
        path = C.create_string_buffer(4096)
        if (lib.proc_pid_rusage(pid, 0, usage) or not lib.proc_pidpath(pid, path, len(path))
                or not lib.proc_pidinfo(pid, 4, 0, task, C.sizeof(task))):  # PROC_PIDTASKINFO
            yield dict(pid=pid, error=os.strerror(C.get_errno()))
            continue
        size = lib.proc_pidinfo(pid, 1, 0, None, 0)  # PROC_PIDLISTFDS, 8 bytes per proc_fdinfo
        used = lib.proc_pidinfo(pid, 1, 0, C.create_string_buffer(size), size) if size > 0 else size
        yield dict(pid=pid, name=Path(os.fsdecode(path.value)).name, started=usage[10],
                   memory_bytes=usage[9], cpu_seconds=(usage[2] + usage[3]) * base[0] / base[1] / 1e9,
                   threads=task[21], open_files=used // 8 if used >= 0 else None, command='' if smoke else live.command_of(pid))


def windows_handles(pid):
    """Handle value -> object type index. HandleCount alone includes threads, events, etc."""
    kernel = C.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.restype = C.c_void_p
    process = C.c_void_p(kernel.OpenProcess(0x400, False, pid))  # PROCESS_QUERY_INFORMATION
    if not process:
        raise C.WinError(C.get_last_error())
    try:
        # ProcessHandleInformation: two ULONG_PTRs, then PROCESS_HANDLE_TABLE_ENTRY_INFO entries.
        size = C.c_ulong(4096)
        while True:
            buf = C.create_string_buffer(size.value)
            status = C.windll.ntdll.NtQueryInformationProcess(process, 51, buf, len(buf), C.byref(size))
            if status == 0:
                break
            if size.value <= len(buf):
                raise OSError(f'NtQueryInformationProcess: {status:#x}')
        count, _ = struct.unpack_from('PP', buf)
        entry = struct.Struct('PPP4I')
        start = struct.calcsize('PP')
        entries = memoryview(buf)[start:start + count * entry.size]
        return {handle: kind for handle, _, _, _, kind, _, _ in entry.iter_unpack(entries)}
    finally:
        kernel.CloseHandle(process)


def windows_processes(root):
    import msvcrt
    with open(__file__, 'rb') as file:
        file_type = windows_handles(os.getpid())[msvcrt.get_osfhandle(file.fileno())]
    # Win32_Process: PrivatePageCount is private bytes, CPU times are in 100 ns units.
    script = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$all = Get-CimInstance Win32_Process
$ids = @(__ROOT__)
for ($i = 0; $i -lt $ids.Count; $i++) {
    $p = $all | Where-Object ProcessId -eq $ids[$i]
    $ids += @($all | Where-Object ParentProcessId -eq $ids[$i] | Select-Object -ExpandProperty ProcessId)
    if ($p) {
        @{pid=$p.ProcessId; name=$p.Name; command=$p.CommandLine; started=$p.CreationDate.Ticks
          memory_bytes=$p.PrivatePageCount; cpu_seconds=($p.UserModeTime+$p.KernelModeTime)/1e7
          threads=$p.ThreadCount} | ConvertTo-Json -Compress
    }
}
"""
    rows = live.output(['powershell', '-NoProfile', '-NonInteractive', '-Command', script.replace('__ROOT__', str(root))])
    for line in rows.splitlines():
        p = json.loads(line)
        try:
            p['open_files'] = sum(kind == file_type for kind in windows_handles(p['pid']).values())
        except OSError as e:  # a child can exit between the snapshot and OpenProcess
            p.update(open_files=None, file_error=str(e))
        yield p


def report(samples):
    # Parallel Electron processes of the same kind keep their own slots until they exit.
    slots, points = {}, defaultdict(lambda: defaultdict(list))
    for sample in samples:
        active = {(p['pid'], p.get('started')) for p in sample['processes']}
        slots = {key: name for key, name in slots.items() if key in active}
        for p in sample['processes']:
            if 'error' in p:
                continue
            key = p['pid'], p.get('started')
            if key not in slots:
                name, index = p['name'], 1
                while name in slots.values():
                    index += 1
                    name = f"{p['name']}#{index}"
                slots[key] = name
            points[slots[key]][key].append((sample['seconds'] / 3600, p['memory_bytes'] / 1e6))

    hidden = {s['actions']['hidden_pid'] for s in samples if 'hidden_pid' in s.get('actions', {})}
    errors = Counter(line.partition(':')[0] for s in samples for line in s.get('errors', ()))
    rows = {}
    print('process  start_MB  end_MB  MB/hour  slope_SE  restarts  of_which_hidden  log_errors  PIDs')
    for name, lives in points.items():
        # A fresh process has its own baseline. Fit one slope with a separate intercept per lifetime.
        centered = []
        for data in lives.values():
            t0, m0 = map(statistics.fmean, zip(*data))
            centered.extend((t - t0, m - m0) for t, m in data)
        xx = sum(x * x for x, y in centered)
        growth = sum(x * y for x, y in centered) / xx if xx else None
        df = len(centered) - len(lives) - 1
        stderr = math.sqrt(sum((y - growth * x)**2 for x, y in centered) / df / xx) if df > 0 else None
        start = next(iter(lives.values()))[0][1]
        end = next(reversed(lives.values()))[-1][1]
        rows[name] = dict(mb_per_hour=growth, stderr=stderr, restarts=len(lives) - 1)
        values = ['n/a' if v is None else f'{v:.3f}' for v in (start, end, growth, stderr)]
        pids = [pid for pid, _ in lives]
        print(name, *values, len(lives) - 1, sum(pid in hidden for pid in pids[:-1]), errors[name], ','.join(map(str, pids)))
    return rows


def self_test():
    samples = []
    for minute in range(481):
        samples.append(dict(seconds=minute * 60, processes=[
            dict(name='steady', pid=1, memory_bytes=100_000_000),
            dict(name='growing', pid=2, memory_bytes=100_000_000 + round(20_000_000 * minute / 60)),
            dict(name='restarted', pid=3 if minute < 240 else 4,
                 memory_bytes=200_000_000 if minute < 240 else 100_000_000),
        ]))
    rows = report(samples)
    failed = []
    for name, (growth, restarts) in {'steady': (0, 0), 'growing': (20, 0), 'restarted': (0, 1)}.items():
        row = rows[name]
        if (round(row['mb_per_hour'], 3), row['restarts']) != (growth, restarts) or row['stderr'] is None or row['stderr'] > 0.001:
            failed.append(name)
    if failed:
        raise AssertionError(failed)


def probe(h, actions, chat):
    step = 'main window'
    result = {}
    began = time.monotonic()
    try:
        target = h.find_page("window.agenticComplex?.surface === 'main'")
        if not target:
            raise RuntimeError('main page did not answer')
        page = h.page(target)

        def call(expression):
            return page.evaluate('window.agenticComplex.' + expression)

        if not actions:
            call('app.runtime()')
            return

        step = 'switch'
        who = next((c['id'] for c in call('character.list()') if not c['active']), None)
        if not who:
            raise RuntimeError('no other character available')
        switched = call(f'character.switchTo({json.dumps(who)})')
        if not switched['ok']:
            raise RuntimeError(switched['reason'])
        result['character'] = who

        step = 'hide'
        pid = call('app.runtime()')['processes']['avatar']['pid']
        call('avatar.setVisible(false)')
        try:
            def hidden():
                state = call('app.runtime()')
                return state['visibility']['hidden'] and state['processes']['avatar']['state'] == 'stopped'
            if not live.wait(hidden, 30):
                raise TimeoutError('renderer did not stop')
            result['hidden_pid'] = pid
            before = h.mark()
            step = 'show'
        finally:
            call('avatar.setVisible(true)')

        def visible():
            return (f'HOSTLINK hello character={who} ' in h.log_slice(before, h.mark())['shell']
                    and not call('app.runtime()')['visibility']['hidden'])

        if not live.wait(visible, 90, 0.5):
            raise TimeoutError('renderer did not show the selected character')
        step = 'motion'
        motion = next((a for a in call('avatar.actions()') if a['enabled'] and a['playable']), None)
        if not motion:
            raise RuntimeError('no playable motion')
        call(f"avatar.playAction({json.dumps(motion['id'])}, 1)")
        result['motion'] = motion['id']
        if chat:
            step = 'chat'
            sent = call("agentd.request('POST', '/say', {text:'你好，今天过得怎么样？', source:'text'})")
            if sent['status'] != 202:
                raise RuntimeError(f"/say {sent['status']} {sent.get('error')}")
            # The accepted turn's own trace, without reading conversation text.
            with closing(sqlite3.connect((h.state / 'activity.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
                def answered():
                    events = dict(db.execute("SELECT kind, CASE kind WHEN 'line.parsed' THEN json_extract(event, '$.attrs.text.len') "
                                             "ELSE json_extract(event, '$.attrs.state') END FROM trace_events WHERE trace_id=? "
                                             "AND kind IN ('line.parsed', 'turn.settled')", (sent['body']['trace_id'],)))
                    if 'turn.settled' not in events:
                        return False
                    state = events['turn.settled']
                    if state != 'completed' or not events.get('line.parsed'):
                        raise RuntimeError(f'turn {state} without a completed reply')
                    return True
                if not live.wait(answered, 150, 0.5):
                    raise TimeoutError('no reply within 150 s')
            result['answered'] = True
    except (OSError, RuntimeError, sqlite3.Error, http.client.HTTPException) as e:
        result['error'] = f'{step}: {e}'
        h.close_pages()
    return dict(result, duration_s=time.monotonic() - began)


def measure(proc, output, args, h=None):
    samples, pending = [], None
    minutes = 2 if args.smoke else 480
    if h:
        mark = dict.fromkeys(h.logs, 0)
    start = time.monotonic()
    with ThreadPoolExecutor(max_workers=1) as worker:
        for minute in range(minutes + 1):
            time.sleep(max(0, start + minute * 60 - time.monotonic()))
            sample = dict(time=time.time(), seconds=time.monotonic() - start, processes=[], errors=[])
            if proc.poll() is not None:
                sample['errors'].append(f'process {proc.pid} exited early ({proc.returncode})')
            else:
                readings = windows_processes(proc.pid) if WINDOWS else mac_processes(proc.pid, args.smoke)
                for p in readings:
                    command = p.pop('command', '') or ''
                    if 'error' in p or 'file_error' in p:
                        sample['errors'].append(f"pid {p['pid']}: {p.get('error') or p['file_error']}")
                    sample['processes'].append(p)
                    if not h or 'error' in p:
                        continue
                    if p['pid'] == proc.pid:
                        p['name'] = 'shell'
                    elif kind := re.search(r'--type=(\S+)', command):
                        p['name'] += '/' + kind[1]
                    elif '--state-dir ' in command:
                        p['name'] = 'agentd'
                    elif p['name'] in ('AgenticComplexMetalAvatar', 'efw.exe'):
                        p['name'] = 'avatar'
                    elif p['name'] in ('ac-helper', 'ac-helper.exe'):
                        p['name'] = 'helper'
            if h:
                end = h.mark()
                for name, text in h.log_slice(mark, end).items():
                    for line in text.splitlines():
                        if line and (name.endswith('.jsonl') or (not line.startswith('{') and PROBLEM.search(line))):
                            owner = {'agentd-error.jsonl': 'agentd', 'error.jsonl': 'shell'}.get(name, name)
                            sample['errors'].append(f'{owner}: {line}')
                mark = end
                if proc.returncode is None and not packaged.health_ok(live.AGENTD_PORT):
                    sample['errors'].append('agentd health check failed')
                if pending and (pending.done() or minute == minutes or proc.returncode is not None):
                    if result := pending.result():
                        sample['actions'] = result
                        if 'error' in result:
                            sample['errors'].append(result['error'])
                    pending = None
                if minute < minutes and proc.returncode is None:
                    due = minute % args.interval_minutes == 0
                    if pending and due:
                        sample['errors'].append('previous action cycle still pending')
                    elif not pending:
                        pending = worker.submit(probe, h, due, args.allow_model_calls)
            print(json.dumps(sample), file=output, flush=True)
            samples.append(sample)
            if proc.returncode is not None:
                break
    report(samples)
    errors = [error for sample in samples for error in sample['errors']]
    for error in errors:
        print(error)
    replies = sum(s.get('actions', {}).get('answered', False) for s in samples)
    chat = f'{replies} replies' if args.allow_model_calls and h else 'chat off'
    print(f'{len(samples)} samples, {chat}, {len(errors)} errors. {args.out}')
    return int(bool(errors))


def soak(args, output, support):
    live.check_isolated(support, support / 'agentd', [])
    catalog = json.loads((args.library / 'current.json').read_text(encoding='utf-8'))
    drawable = [r for r in catalog['characters'] if r['render'] and 'worn_by' not in r and (not WINDOWS or r['vulkan_frame'])]
    drawable.sort(key=lambda r: r['id'] != catalog['default_character'])
    if len(drawable) < 2:
        raise SystemExit('The soak needs two characters drawable on this platform')
    app = args.app.resolve()
    home = app.parent if WINDOWS else app
    parts = home / ('resources/components' if WINDOWS else 'Contents/Resources/components')
    bundled = {p.parent.name: (p, json.loads((p.parent / 'component.json').read_text(encoding='utf-8'))['entrypoints'])
               for p in parts.glob('*/payload')}
    config = packaged.base_config(home, bundled, support, live.AGENTD_PORT)
    config.update(onboarding_done=True, character=drawable[0]['id'])
    config['plugins']['light_ai'] = args.allow_model_calls
    if WINDOWS:
        config['avatar_executable'] = str(home / 'bin/efw.exe')
        live.windows.new_profile(support / 'electron')
    packaged.compose(config, [args.library / c['package'] for c in drawable[:2]])
    h = live.WindowsHarness(support, support, support, 0) if WINDOWS else live.Harness(support, support)
    h.state = support / 'agentd'
    h.logs = {name: support / 'logs' / f'{name}.log' for name in ('agentd', 'avatar', 'helper', 'services', 'ui')}
    h.logs.update(shell=support / 'logs/companion.log', electron=support / 'console.log')
    for name in ('error.jsonl', 'agentd-error.jsonl'):
        h.logs[name] = support / 'logs' / name
    path = support / 'config.json'
    h._write(path, config)
    for port in (live.AGENTD_PORT, live.DEBUG_PORT):
        if live.listening(port):
            raise SystemExit(f'Port {port} is in use')
    command = [app if WINDOWS else packaged.app_executable(app), '--config', path, '--show-main',
               *packaged.ELECTRON_ARGUMENTS, f'--remote-debugging-port={live.DEBUG_PORT}']
    with h.logs['electron'].open('ab') as h.console_log:
        h.console = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=h.console_log, stderr=subprocess.STDOUT,
                                     env={k: v for k, v in os.environ.items() if k != 'ELECTRON_RUN_AS_NODE'},
                                     start_new_session=not WINDOWS,
                                     creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if WINDOWS else 0)
        try:
            def ready():
                if h.console.poll() is not None:
                    return True  # measure records the exit and the launch errors
                return packaged.health_ok(live.AGENTD_PORT) and h.find_page(
                    "window.agenticComplex?.surface === 'main' && window.agenticComplex.app.runtime().then(s => !!s.character.current)")
            if not live.wait(ready, 120, 0.5):
                raise TimeoutError('main page, agentd or character did not start within 120 s')
            status = measure(h.console, output, args, h)
            if h.console.poll() is None:
                target = h.find_page("window.agenticComplex?.surface === 'main'")
                if target:
                    h.page(target).evaluate("(window.agenticComplex.app.action('quit'), true)")
                    if not live.wait(lambda: h.console.poll() is not None, 60):
                        raise TimeoutError('shell did not quit within 60 s')
            return status or h.console.returncode
        finally:
            h.stop_console()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--self-test', action='store_true')
    mode.add_argument('--smoke', action='store_true', help='measure a harmless child for two minutes')
    mode.add_argument('--app', type=Path)
    parser.add_argument('--library', type=Path, default=live.ROOT / '.local/library')
    parser.add_argument('--out', type=Path, default=Path('soak.jsonl'), help='new JSON Lines file')
    parser.add_argument('--interval-minutes', type=int, default=10)
    parser.add_argument('--allow-model-calls', action='store_true', help='send one chat line per cycle (may cost money)')
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    if args.interval_minutes <= 0:
        parser.error('--interval-minutes must be positive')
    with args.out.open('x', encoding='utf-8') as output:
        if args.smoke:
            code = "import sys; print('ready', flush=True); sys.stdin.read()"
            with subprocess.Popen([sys.executable, '-I', '-c', code], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
                child.stdout.readline()
                status = measure(child, output, args)
            return child.returncode or status
        with tempfile.TemporaryDirectory(prefix='soak-') as directory:
            return soak(args, output, Path(directory).resolve())


if __name__ == '__main__':
    sys.exit(main())
