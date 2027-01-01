#!/usr/bin/env python3
"""First come, first served machine locks shared by the main checkout and its worktrees; a waiter never times out.

Usage: fifo_lock.py run [--yield | --shared] <name> <label> <command...>
       fifo_lock.py status
A lock is <lock dir>/<name>.queue/ with one ticket file per participant, named by arrival time and pid. The first
live ticket holds it. A lock in BY_LOAD (`gate`) admits its first waiter when nothing holds, or when the
1-min load is under LOAD_MAX and the newest admission ADMIT_S old; <ticket>.held marks a holder.
A lock in SHARED serves up to that many --shared tickets at once, still in arrival order; any other ticket has it alone.
A ticket's process locks the file with flock or a Windows byte lock. An unlocked ticket is dead, whatever its pid.
run sets LOCK_HELD_<name>=1 for <command>, and with it already 1 runs <command> directly. --yield stops the command while
a ticket without --yield waits, and starts it again after.
A process whose $AAC_LOCK_FIRST lists the lock queues ahead of the other waiters.
$AAC_LOCK_DIR, $AAC_LOCK_LOAD_MAX and $AAC_LOCK_ADMIT_S override the lock dir, LOAD_MAX and ADMIT_S.
"""
import contextlib
import datetime
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

BY_LOAD = {'gate'}
SHARED = {'runner-win': 3}
LOAD_MAX = os.cpu_count()
ADMIT_S = 30
POLL_S = 1
# Seconds a stopped command has before it is killed. Without --yield it may have programs of its own to end and settings
# to restore, which a kill would leave: tools/dev/live_e2e needs up to 2 minutes when the app hangs.
STOP_S = 30
CLEANUP_S = 300
TICKET = re.compile(r'\d{20}-\d+')
FIRST_ENV = 'AAC_LOCK_FIRST'
# {ticket path: the open file that holds its flock} of this process's tickets.
OWN = {}


def start_child(argv, **options):
    """A Windows Job Object closes the whole tree even if TerminateProcess kills the lock holder."""
    if os.name == 'nt':
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'agent/agentd'))
        try:
            from infra.platform import start_group
        finally:
            sys.path.pop(0)
        return start_group(argv, **options)
    return subprocess.Popen(argv, **options)


def release_child(child):
    if os.name == 'nt':
        from infra.platform import release_group
        release_group(child)


def lock_dir(directory=None):
    if directory is not None:
        return Path(directory)
    if os.environ.get('AAC_LOCK_DIR'):
        return Path(os.environ['AAC_LOCK_DIR'])
    here = Path(__file__).resolve().parent
    common = subprocess.run(['git', '-C', str(here), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                            capture_output=True, text=True, encoding='utf-8', errors='replace').stdout.strip()
    return (Path(common).parent if common else here.parents[1]) / '.local/cache'


def variable(name):
    return 'LOCK_HELD_' + re.sub(r'[^A-Za-z0-9_]', '_', name)


def alive(pid):
    if os.name == 'nt':
        # os.kill(pid, 0) would terminate the process on Windows.
        import _winapi
        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        except PermissionError:
            return True
        except OSError as error:
            if error.winerror == 87:  # ERROR_INVALID_PARAMETER: no such pid
                return False
            raise
        try:
            return _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT
        finally:
            _winapi.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def utc():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def take(file, blocking=True):
    """Held until close. Windows byte locks deny reads, so lock a byte beyond the ticket text."""
    if os.name == 'nt':
        import msvcrt
        file.seek(1 << 30)
        while True:
            try:
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
                file.seek(0)
                return True
            except PermissionError:
                if not blocking:
                    return False
                time.sleep(0.05)
    import fcntl
    try:
        fcntl.flock(file, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def locked(path):
    """Whether a process holds the ticket; a free one is taken and let go at once."""
    with open(path, 'rb') as ticket:
        return not take(ticket, blocking=False)


def marker(path):
    """The file whose existence marks the ticket at path of a BY_LOAD lock admitted; its mtime is the admission's."""
    return path.with_name(path.name + '.held')


def queue(name, directory=None):
    """The live tickets in arrival order; position is from 1, and admitted (epoch s) is only on a BY_LOAD holder."""
    folder = lock_dir(directory) / f'{name}.queue'
    # Windows cannot rename or remove a ticket while a reader has it open.
    with entering(folder) if os.name == 'nt' else contextlib.nullcontext():
        return read_queue(name, folder)


def read_queue(name, folder):
    found = []
    for path in sorted(folder.iterdir()) if folder.is_dir() else []:
        if not TICKET.fullmatch(path.name):
            continue
        try:
            ticket = json.loads(path.read_text(encoding='utf-8'))
            live = locked(path)
        except FileNotFoundError:
            # Its holder left since iterdir.
            continue
        if not live:
            path.unlink(missing_ok=True)
            marker(path).unlink(missing_ok=True)
            continue
        found.append(dict(ticket, ticket=path.name))
    # A ticket that acquired the lock holds it until it leaves, under whatever rule the process reading it follows.
    holders, blocked = [ticket for ticket in found if ticket.get('acquired')], False
    for position, ticket in enumerate(found, 1):
        if name in BY_LOAD:
            try:
                ticket.update(position=position, holding=True,
                              admitted=marker(folder / ticket['ticket']).stat().st_mtime)
            except FileNotFoundError:
                ticket.update(position=position, holding=False)
            continue
        holding = ticket.get('acquired', False)
        if not holding and not blocked:
            holding = not holders or len(holders) < SHARED.get(name, 1) and all(t.get('shared') for t in [ticket, *holders])
            holders += [ticket] * holding
            blocked = not holding
        ticket.update(position=position, holding=holding)
    return found


def admits(tickets, mine):
    holding = [t for t in tickets if t['holding']]
    if next(t for t in tickets if not t['holding']) is not mine:
        return False
    if not holding:
        return True
    load_max = float(os.environ.get('AAC_LOCK_LOAD_MAX', LOAD_MAX))
    admit_s = float(os.environ.get('AAC_LOCK_ADMIT_S', ADMIT_S))
    return hasattr(os, 'getloadavg') and os.getloadavg()[0] < load_max and time.time() - max(
        t['admitted'] for t in holding) >= admit_s


def holders(name, directory=None):
    return [ticket for ticket in queue(name, directory) if ticket['holding']]


@contextlib.contextmanager
def entering(folder):
    folder.mkdir(parents=True, exist_ok=True)
    with open(folder / '.lock', 'a+b') as lock:
        take(lock)
        yield


def enter(folder, label, yields, shared=False):
    """Writes this process's ticket at the end of the queue, or with $AAC_LOCK_FIRST ahead of the other waiters."""
    name = folder.name[:-len('.queue')]
    first = name in os.environ.get(FIRST_ENV, '').split(',')
    with entering(folder):
        # Under the lock no other ticket comes in, so this one sorts after all that are there, whatever the clock does.
        last = max((int(p.name.split('-')[0]) for p in folder.iterdir() if TICKET.fullmatch(p.name)), default=0)
        stamp = max(time.time_ns(), last + 1)
        if first:
            tickets = read_queue(name, folder)
            # Behind every holder.
            wall = max((n for n, t in enumerate(tickets) if t.get('acquired')), default=-1)
            behind = next((n for n, t in enumerate(tickets)
                           if n > wall and not t['holding'] and not t.get('first')), None)
            if behind is not None:
                # Nobody may hold a lock the load keeps back: then it goes ahead of the whole queue.
                ahead, after = (int(t['ticket'].split('-')[0]) for t in ([{'ticket': '0'}] + tickets)[behind:behind + 2])
                stamp = ahead + 1 if after - ahead > 1 else stamp
        path = folder / f'{stamp:020d}-{os.getpid()}'
        partial = folder / f'.{path.name}'
        partial.write_text(json.dumps({'pid': os.getpid(), 'label': label, 'since': utc(), 'yield': yields,
                                       'first': first, 'shared': shared}), encoding='utf-8')
        # Windows readers take the directory lock. POSIX readers need a ticket locked before publication.
        if os.name == 'nt':
            os.replace(partial, path)
            ticket = open(path, 'r+', encoding='utf-8')
        else:
            ticket = open(partial, 'r+', encoding='utf-8')
        take(ticket)
        if os.name != 'nt':
            os.replace(partial, path)
        OWN[path] = ticket
    return path


def leave(path):
    with entering(path.parent) if os.name == 'nt' else contextlib.nullcontext():
        marker(path).unlink(missing_ok=True)
        ticket = OWN.pop(path, None)
        if ticket is not None:
            ticket.close()
        path.unlink(missing_ok=True)


def acquire(path):
    text = json.dumps(dict(json.loads(path.read_text(encoding='utf-8')), acquired=True))
    ticket = OWN[path]
    # Written before the truncate, which the longer text makes a no-op: no reader finds the file empty.
    ticket.seek(0)
    ticket.write(text)
    ticket.truncate()
    ticket.flush()


def waiting(name, label, mine, tickets):
    ahead = ', '.join(f'{t["label"]} since {t["since"]}' for t in tickets if t['holding'])
    return f'lock {name}: {label} waits at position {mine["position"]} for {ahead}'


def wait(name, directory, path, label, on_wait, stop=None):
    """Seconds until the ticket at path holds the lock; None once stop() is true while it waits."""
    start, told = time.monotonic(), None
    while True:
        tickets = queue(name, directory)
        mine = next(t for t in tickets if t['ticket'] == path.name)
        if mine['holding'] or name in BY_LOAD and admits(tickets, mine):
            # Settled under the lock a first ticket enters by, so that none goes ahead of a ticket that holds.
            with entering(path.parent):
                tickets = read_queue(name, path.parent)
                mine = next(t for t in tickets if t['ticket'] == path.name)
                if mine['holding'] or name in BY_LOAD and admits(tickets, mine):
                    if not mine['holding']:
                        marker(path).touch()
                    acquire(path)
                    return time.monotonic() - start
            continue
        if on_wait and mine['position'] != told:
            told = mine['position']
            on_wait(waiting(name, label, mine, tickets))
        if stop and stop():
            return None
        time.sleep(POLL_S)


@contextlib.contextmanager
def held(name, label, directory=None, on_wait=None, stop=None, shared=False):
    """Holds the lock and yields the seconds waited; None without the lock once stop() is true at a poll."""
    if os.environ.get(variable(name)) == '1':
        yield 0.0
        return
    folder = lock_dir(directory) / f'{name}.queue'
    path = enter(folder, label, False, shared)
    try:
        waited = wait(name, folder.parent, path, label, on_wait, stop)
        if waited is None:
            leave(path)
        yield waited
    finally:
        leave(path)


def run(name, label, argv, yields, shared=False):
    key = variable(name)
    if os.environ.get(key) == '1':
        os.execvp(argv[0], argv)
    folder = lock_dir() / f'{name}.queue'
    env = dict(os.environ, **{key: '1'})
    tell = lambda text: print(text, file=sys.stderr, flush=True)
    state = {'child': None, 'path': None, 'stopping': None}

    def on_signal(signum, _frame):
        state['stopping'] = signum
        child = state['child']
        if state.get('starting'):
            return
        if child is None or child.returncode is not None:
            raise SystemExit(128 + signum)
    def reap(child):
        # What a --yield command left in its own group may not outlive its turn; others stay in the group of the caller.
        if os.name == 'nt':
            release_child(child)
        elif yields:
            with contextlib.suppress(ProcessLookupError, PermissionError):  # Darwin: EPERM for zombies only
                os.killpg(child.pid, signal.SIGKILL)
    def stop(child, signum):
        if os.name == 'nt':
            child.terminate()
        else:
            child.send_signal(signum)
        try:
            child.wait(STOP_S if yields else CLEANUP_S)
        except subprocess.TimeoutExpired:
            child.kill()
        reap(child)
        child.wait()
        state['child'] = None
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    try:
        state['path'] = enter(folder, label, yields, shared)
        wait(name, folder.parent, state['path'], label, tell)
        while True:
            # A signal while it starts is only noted: the loop below stops the child once state has it.
            state['starting'] = True
            child = state['child'] = start_child(argv, env=env, start_new_session=yields)
            state['starting'] = False
            other = None
            while other is None and state['stopping'] is None:
                try:
                    code = child.wait(POLL_S)
                    reap(child)
                    return code if code >= 0 else 128 - code
                except subprocess.TimeoutExpired:
                    pass
                if yields and state['stopping'] is None:
                    tickets = queue(name, folder.parent)
                    mine = next(t['position'] for t in tickets if t['ticket'] == state['path'].name)
                    other = next((t for t in tickets if t['position'] > mine and not t.get('yield')
                                  and not t['holding']), None)
            if other is not None:
                tell(f'lock {name}: {label} yields to {other["label"]}')
            stop(child, state['stopping'] or signal.SIGTERM)
            if state['stopping'] is not None:
                return 128 + state['stopping']
            leave(state['path'])
            state['path'] = enter(folder, label, yields)
            wait(name, folder.parent, state['path'], label, tell)
            tell(f'lock {name}: {label} resumes')
    finally:
        # The ticket goes only once its command is gone.
        if state['child'] is not None and state['child'].poll() is None:
            stop(state['child'], signal.SIGTERM)
        if state['path'] is not None:
            leave(state['path'])


def status():
    for folder in sorted(lock_dir().glob('*.queue')):
        tickets = queue(folder.name[:-len('.queue')], folder.parent)
        if tickets:
            print(folder.name[:-len('.queue')])
            for t in tickets:
                place = 'holds' if t['holding'] else f'waits at {t["position"]}'
                first = ', first' if t.get('first') else ''
                print(f'  {place}: {t["label"]} since {t["since"]} (pid {t["pid"]}{first})')
    return 0


def main(argv):
    if argv[:1] == ['status']:
        return status()
    if argv[:1] == ['run']:
        rest = argv[1:]
        option = rest.pop(0) if rest[:1] in (['--yield'], ['--shared']) else None
        if len(rest) >= 3:
            return run(rest[0], rest[1], rest[2:], option == '--yield', option == '--shared')
    print('usage: fifo_lock.py run [--yield | --shared] <name> <label> <command...> | fifo_lock.py status',
          file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
