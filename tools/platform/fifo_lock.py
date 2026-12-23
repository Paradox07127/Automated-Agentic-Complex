#!/usr/bin/env python3
"""First come, first served machine locks shared by the main checkout and its worktrees; a waiter never times out.

Usage: fifo_lock.py run [--yield | --exclusive] <name> <label> <command...>
       fifo_lock.py status
A lock is <lock dir>/<name>.queue/ with one ticket file per participant, named by arrival time and pid. The first
SLOTS[name] (default 1) live tickets hold it. A lock in BY_LOAD (`gate`) admits its first waiter when nothing holds, or
when the 1-min load is under LOAD_MAX and the newest admission ADMIT_S old; <ticket>.held marks a holder.
A ticket's process holds a flock on the ticket file: a ticket nobody locks is dead, whatever its pid.
run sets LOCK_HELD_<name>=1 for <command>, and with it already 1 runs <command> directly. --yield stops the command while
a ticket without --yield waits, and starts it again after. --exclusive holds the lock alone, as the first live ticket.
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

SLOTS = {'win-gate': 2}
BY_LOAD = {'gate'}
LOAD_MAX = os.cpu_count()
ADMIT_S = 30
POLL_S = 1
STOP_S = 30
TICKET = re.compile(r'\d{20}-\d+')
FIRST_ENV = 'AAC_LOCK_FIRST'
# {ticket path: the open file that holds its flock} of this process's tickets.
OWN = {}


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
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def utc():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def locked(path):
    """Whether a process holds the flock of the ticket at path; a free one is taken and let go at once."""
    import fcntl
    with open(path, 'rb') as ticket:
        try:
            fcntl.flock(ticket, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    return False


def marker(path):
    """The file whose existence marks the ticket at path of a BY_LOAD lock admitted; its mtime is the admission's."""
    return path.with_name(path.name + '.held')


def queue(name, directory=None):
    """The live tickets in arrival order; position is from 1, and admitted (epoch s) is only on a BY_LOAD holder."""
    folder = lock_dir(directory) / f'{name}.queue'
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
    behind_exclusive = False
    # A ticket that acquired the lock holds it until it leaves, under whatever rule the process reading it follows.
    held = sum(1 for ticket in found if ticket.get('acquired'))
    for position, ticket in enumerate(found, 1):
        if name in BY_LOAD:
            try:
                ticket.update(position=position, holding=True,
                              admitted=marker(folder / ticket['ticket']).stat().st_mtime)
            except FileNotFoundError:
                ticket.update(position=position, holding=False)
            continue
        exclusive = ticket.get('exclusive', False)
        holding = ticket.get('acquired', False)
        if not holding:
            free = position == 1 and not held if exclusive else held < SLOTS.get(name, 1)
            holding = free and not behind_exclusive
            held += holding
        ticket.update(position=position, holding=holding)
        behind_exclusive = behind_exclusive or exclusive
    return found


def admits(tickets, mine):
    holding = [t for t in tickets if t['holding']]
    if next(t for t in tickets if not t['holding']) is not mine or any(t.get('exclusive') for t in holding):
        return False
    if not holding:
        return True
    load_max = float(os.environ.get('AAC_LOCK_LOAD_MAX', LOAD_MAX))
    admit_s = float(os.environ.get('AAC_LOCK_ADMIT_S', ADMIT_S))
    return (not mine.get('exclusive') and os.getloadavg()[0] < load_max
            and time.time() - max(t['admitted'] for t in holding) >= admit_s)


def holders(name, directory=None):
    return [ticket for ticket in queue(name, directory) if ticket['holding']]


@contextlib.contextmanager
def entering(folder):
    # POSIX only: on Windows the gate and the dev console import this module but queue no ticket.
    import fcntl
    folder.mkdir(parents=True, exist_ok=True)
    with open(folder / '.lock', 'w', encoding='utf-8') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def enter(folder, label, yields, exclusive=False):
    """Writes this process's ticket at the end of the queue, or with $AAC_LOCK_FIRST ahead of the other waiters."""
    name = folder.name[:-len('.queue')]
    first = name in os.environ.get(FIRST_ENV, '').split(',')
    with entering(folder):
        # Under the lock no other ticket comes in, so this one sorts after all that are there, whatever the clock does.
        last = max((int(p.name.split('-')[0]) for p in folder.iterdir() if TICKET.fullmatch(p.name)), default=0)
        stamp = max(time.time_ns(), last + 1)
        if first:
            tickets = queue(name, folder.parent)
            # Behind every holder, and behind an exclusive first waiter, which a stream of first tickets would starve.
            head = next((n for n, t in enumerate(tickets) if not t['holding']), None)
            wall = head if head is not None and tickets[head].get('exclusive') else -1
            wall = max([wall] + [n for n, t in enumerate(tickets) if t.get('acquired')])
            behind = next((n for n, t in enumerate(tickets)
                           if n > wall and not t['holding'] and not t.get('first')), None)
            if behind is not None:
                ahead, after = (int(tickets[n]['ticket'].split('-')[0]) for n in (behind - 1, behind))
                stamp = ahead + 1 if after - ahead > 1 else stamp
        path = folder / f'{stamp:020d}-{os.getpid()}'
        partial = folder / f'.{path.name}'
        import fcntl
        ticket = open(partial, 'w', encoding='utf-8')
        # Taken before the ticket has its name, so that no reader finds it unlocked; the rename keeps the inode.
        fcntl.flock(ticket, fcntl.LOCK_EX)
        ticket.write(json.dumps({'pid': os.getpid(), 'label': label, 'since': utc(), 'yield': yields,
                                 'first': first, 'exclusive': exclusive}))
        ticket.flush()
        os.replace(partial, path)
        OWN[path] = ticket
    return path


def leave(path):
    marker(path).unlink(missing_ok=True)
    path.unlink(missing_ok=True)
    ticket = OWN.pop(path, None)
    if ticket is not None:
        ticket.close()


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
                tickets = queue(name, directory)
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
def held(name, label, directory=None, on_wait=None, exclusive=False, stop=None):
    """Holds the lock and yields the seconds waited; None without the lock once stop() is true at a poll."""
    if os.environ.get(variable(name)) == '1':
        yield 0.0
        return
    folder = lock_dir(directory) / f'{name}.queue'
    path = enter(folder, label, False, exclusive)
    try:
        waited = wait(name, folder.parent, path, label, on_wait, stop)
        if waited is None:
            leave(path)
        yield waited
    finally:
        leave(path)


def run(name, label, argv, yields, exclusive=False):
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
        if yields:
            with contextlib.suppress(ProcessLookupError, PermissionError):  # Darwin: EPERM for zombies only
                os.killpg(child.pid, signal.SIGKILL)
    def stop(child, signum):
        child.send_signal(signum)
        try:
            child.wait(STOP_S)
        except subprocess.TimeoutExpired:
            pass
        reap(child)
        child.wait()
        state['child'] = None
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    try:
        state['path'] = enter(folder, label, yields, exclusive)
        wait(name, folder.parent, state['path'], label, tell)
        while True:
            # A signal while it starts is only noted: the loop below stops the child once state has it.
            state['starting'] = True
            child = state['child'] = subprocess.Popen(argv, env=env, start_new_session=yields)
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
                marks = ''.join(f', {mark}' for mark in ('first', 'exclusive') if t.get(mark))
                print(f'  {place}: {t["label"]} since {t["since"]} (pid {t["pid"]}{marks})')
    return 0


def main(argv):
    if argv[:1] == ['status']:
        return status()
    if argv[:1] == ['run']:
        rest = argv[1:]
        flags = set()
        while rest[:1] in (['--yield'], ['--exclusive']):
            flags.add(rest.pop(0))
        if len(rest) >= 3 and len(flags) < 2:
            return run(rest[0], rest[1], rest[2:], '--yield' in flags, '--exclusive' in flags)
    print('usage: fifo_lock.py run [--yield | --exclusive] <name> <label> <command...> | fifo_lock.py status',
          file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
