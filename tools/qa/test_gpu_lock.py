"""tools/platform/fifo_lock.py and its wrapper gpu-lock.sh in a temporary AAC_LOCK_DIR."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

PLATFORM = Path(__file__).resolve().parents[2] / 'tools/platform'
SCRIPT = PLATFORM / 'gpu-lock.sh'
FIFO = PLATFORM / 'fifo_lock.py'
sys.path.insert(0, str(PLATFORM))
import fifo_lock


def until(condition, seconds=30):
    deadline = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError(f'not reached in {seconds} s')
        time.sleep(0.05)


def naming(path):
    """pids of the processes whose command line names path."""
    lines = subprocess.run(['ps', '-axo', 'pid=,command='], capture_output=True, text=True, check=True).stdout
    return [int(line.split(None, 1)[0]) for line in lines.splitlines() if path in line]


def leaves_no_process(test, path):
    """A cleanup run after the test's own: fails it, and kills them, if processes naming path are left; one left
    waiting for a file in a deleted tmp loops forever."""
    try:
        until(lambda: not naming(path), 5)
    except AssertionError:
        left = naming(path)
        for pid in left:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        test.fail(f'left running: {left}')


def dead_pid():
    done = subprocess.Popen([sys.executable, '-c', 'pass'])
    done.wait()
    return done.pid


class FifoLock(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(leaves_no_process, self, self.tmp.name)
        self.dir = Path(self.tmp.name)
        # A command fifo_lock.py run starts (a gpu block's suites) has LOCK_HELD_<name>; these runs must queue. Under the
        # gate runner they inherit its AAC_LOCK_FIRST.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('LOCK_HELD_') and k != fifo_lock.FIRST_ENV}
        self.env.update(AAC_LOCK_DIR=self.tmp.name, AAC_LOCK='gpu')

    def start(self, *argv, out=None, env=None):
        stream = open(out, 'w', encoding='utf-8') if out else subprocess.DEVNULL
        # Its own group, which also holds a command started without --yield.
        proc = subprocess.Popen([sys.executable, '-I', str(FIFO), 'run', *argv], env=env or self.env,
                                stdout=stream, stderr=stream if out else subprocess.DEVNULL, start_new_session=True)
        if out:
            stream.close()
        self.addCleanup(self.end, proc)
        return proc

    def end(self, proc):
        """Stops a run and its command; only the run itself stops a --yield command, which has a group of its own."""
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(10)
            except subprocess.TimeoutExpired:
                pass
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):  # Darwin: EPERM for a group left with zombies only
            pass
        proc.wait()

    def labels(self, name='gpu'):
        return [(t['label'], t['holding']) for t in fifo_lock.queue(name, self.dir)]

    def blocker(self, mark):
        """A command that appends mark to the order file and runs until the release file exists."""
        return ['bash', '-c', f'echo {mark} >> "$0/order"; until [ -f "$0/release" ]; do sleep 0.05; done', self.tmp.name]

    def order(self):
        path = self.dir / 'order'
        return path.read_text(encoding='utf-8').split() if path.exists() else []

    def ticket(self, label, name='gate', **fields):
        """Writes a ticket of this live process at the end of name's queue, with room before it for a first ticket."""
        folder = self.dir / f'{name}.queue'
        folder.mkdir(exist_ok=True)
        stamp = 1_000_000 + 10 * len([p for p in folder.iterdir() if fifo_lock.TICKET.fullmatch(p.name)])
        path = folder / f'{stamp:020d}-{os.getpid()}'
        ticket = dict(pid=os.getpid(), label=label, since='2026-12-07T00:00:00Z', first=False, exclusive=False,
                      by_load=name in fifo_lock.BY_LOAD)
        path.write_text(json.dumps(dict(ticket, **fields)), encoding='utf-8')
        # As enter() keeps it: wait() marks the ticket acquired through it.
        fifo_lock.OWN[path] = open(path, 'r+', encoding='utf-8')
        self.addCleanup(lambda: fifo_lock.OWN.pop(path).close())
        return path

    def test_runs_still_holding_when_a_test_ends_are_stopped_with_their_commands(self):
        self.start('gpu', 'holder', *self.blocker('holder'))
        self.start('--yield', 'gate', 'yielder', *self.blocker('yielder'))
        until(lambda: sorted(self.order()) == ['holder', 'yielder'])

    def test_free_lock_runs_the_command(self):
        done = subprocess.run(['bash', str(SCRIPT), 'probe', 'bash', '-c', 'exit 3'], env=self.env,
                              capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 3, done.stderr)
        self.assertEqual(self.labels(), [])

    def test_waiters_get_the_lock_in_arrival_order(self):
        holder = self.start('gpu', 'holder', *self.blocker('holder'))
        until(lambda: self.order() == ['holder'])
        waiters = []
        for n in range(1, 4):
            waiters.append(self.start('gpu', f'w{n}', 'bash', '-c', f'echo w{n} >> "$0/order"', self.tmp.name))
            until(lambda: len(self.labels()) == n + 1)
        self.assertEqual(self.labels(), [('holder', True), ('w1', False), ('w2', False), ('w3', False)])
        (self.dir / 'release').touch()
        for proc in [holder, *waiters]:
            self.assertEqual(proc.wait(60), 0)
        self.assertEqual(self.order(), ['holder', 'w1', 'w2', 'w3'])
        self.assertEqual(self.labels(), [])

    def test_the_win_gate_lock_has_two_holders_and_a_third_waits(self):
        runs = [self.start('win-gate', f'g{n}', *self.blocker(f'g{n}')) for n in range(2)]
        until(lambda: sorted(self.order()) == ['g0', 'g1'])
        runs.append(self.start('win-gate', 'g2', *self.blocker('g2')))
        until(lambda: len(self.labels('win-gate')) == 3)
        self.assertEqual(sorted(h['label'] for h in fifo_lock.holders('win-gate', self.dir)), ['g0', 'g1'])
        self.assertEqual(self.labels('win-gate')[2], ('g2', False))
        self.assertEqual(sorted(self.order()), ['g0', 'g1'])
        (self.dir / 'release').touch()
        for proc in runs:
            self.assertEqual(proc.wait(60), 0)
        self.assertEqual(self.order()[2], 'g2')

    def test_a_waiting_first_ticket_takes_the_next_free_win_gate_slot_ahead_of_earlier_waiters(self):
        hold = lambda mark: ['bash', '-c', f'echo {mark} >> "$0/order"; until [ -f "$0/release-{mark}" ]; do sleep 0.05; done',
                             self.tmp.name]
        runs = [self.start('win-gate', f'g{n}', *hold(f'g{n}')) for n in range(2)]
        until(lambda: sorted(self.order()) == ['g0', 'g1'])
        runs.append(self.start('win-gate', 's1', *hold('s1')))
        until(lambda: len(self.labels('win-gate')) == 3)
        first = dict(self.env, AAC_LOCK_FIRST='win-gate')
        for n, label in enumerate(['r1', 'r2'], 4):
            runs.append(self.start('win-gate', label, *hold(label), env=first))
            until(lambda: len(self.labels('win-gate')) == n)
        runs.append(self.start('win-gate', 's2', *hold('s2')))
        until(lambda: len(self.labels('win-gate')) == 6)
        labels = self.labels('win-gate')
        self.assertEqual(sorted(labels[:2]), [('g0', True), ('g1', True)])
        self.assertEqual(labels[2:], [('r1', False), ('r2', False), ('s1', False), ('s2', False)])
        done = subprocess.run([sys.executable, '-I', str(FIFO), 'status'], env=self.env, capture_output=True, text=True,
                              timeout=30)
        self.assertRegex(done.stdout, r'  waits at 3: r1 since \S+ \(pid \d+, first\)')
        self.assertRegex(done.stdout, r'  waits at 5: s1 since \S+ \(pid \d+\)\n')
        # Each release frees one slot: the next ticket in line starts.
        for mark, started in [('g0', 3), ('r1', 4), ('g1', 5), ('r2', 6), ('s1', 6), ('s2', 6)]:
            (self.dir / f'release-{mark}').touch()
            until(lambda: len(self.order()) == started)
        for proc in runs:
            self.assertEqual(proc.wait(60), 0)
        # g0 and g1 start at once and may write their marks in either order.
        self.assertEqual(sorted(self.order()[:2]), ['g0', 'g1'])
        self.assertEqual(self.order()[2:], ['r1', 'r2', 's1', 's2'])

    def test_an_exclusive_ticket_waits_while_two_tickets_hold_the_win_gate_slots(self):
        self.ticket('g0', 'win-gate')
        self.ticket('g1', 'win-gate')
        self.ticket('install', 'win-gate', exclusive=True)
        self.assertEqual(self.labels('win-gate'), [('g0', True), ('g1', True), ('install', False)])

    def test_an_exclusive_ticket_holds_alone_once_the_tickets_ahead_left(self):
        g0 = self.ticket('g0', 'win-gate')
        self.ticket('install', 'win-gate', exclusive=True)
        self.ticket('g1', 'win-gate')
        self.assertEqual(self.labels('win-gate'), [('g0', True), ('install', False), ('g1', False)])
        g0.unlink()
        self.assertEqual(self.labels('win-gate'), [('install', True), ('g1', False)])

    def test_the_tickets_behind_an_exclusive_ticket_hold_once_it_left(self):
        install = self.ticket('install', 'win-gate', exclusive=True)
        self.ticket('g0', 'win-gate')
        self.ticket('g1', 'win-gate')
        self.ticket('g2', 'win-gate')
        self.assertEqual(self.labels('win-gate'), [('install', True), ('g0', False), ('g1', False), ('g2', False)])
        install.unlink()
        self.assertEqual(self.labels('win-gate'), [('g0', True), ('g1', True), ('g2', False)])

    def test_a_first_ticket_queues_behind_a_waiting_exclusive_ticket(self):
        self.ticket('g0', 'win-gate')
        self.ticket('g1', 'win-gate')
        self.ticket('install', 'win-gate', exclusive=True)
        self.ticket('s1', 'win-gate')
        with mock.patch.dict(os.environ, {fifo_lock.FIRST_ENV: 'win-gate'}):
            fifo_lock.enter(self.dir / 'win-gate.queue', 'r1', False)
        self.assertEqual(self.labels('win-gate'), [('g0', True), ('g1', True), ('install', False), ('r1', False),
                                                   ('s1', False)])

    def test_a_first_ticket_goes_ahead_of_an_exclusive_ticket_that_still_waits_behind_other_waiters(self):
        self.ticket('g0', 'win-gate')
        self.ticket('g1', 'win-gate')
        self.ticket('s0', 'win-gate')
        self.ticket('install', 'win-gate', exclusive=True)
        self.ticket('s1', 'win-gate')
        with mock.patch.dict(os.environ, {fifo_lock.FIRST_ENV: 'win-gate'}):
            fifo_lock.enter(self.dir / 'win-gate.queue', 'r1', False)
        self.assertEqual(self.labels('win-gate'), [('g0', True), ('g1', True), ('r1', False), ('s0', False),
                                                   ('install', False), ('s1', False)])

    def test_a_ticket_that_acquired_holds_until_it_leaves_whatever_the_slot_rule_says_now(self):
        folder = self.dir / 'win-gate.queue'
        s0, s1 = (fifo_lock.enter(folder, label, False) for label in ('s0', 's1'))
        self.addCleanup(lambda: [fifo_lock.leave(p) for p in (s0, s1)])
        for path in (s0, s1):
            self.assertIsNotNone(fifo_lock.wait('win-gate', self.dir, path, path.name, None, stop=lambda: True))
        # A rule that changed since s1 acquired (an older or newer fifo_lock) gives win-gate one slot.
        with mock.patch.dict(fifo_lock.SLOTS, {'win-gate': 1}):
            self.assertEqual(self.labels('win-gate'), [('s0', True), ('s1', True)])
            with mock.patch.dict(os.environ, {fifo_lock.FIRST_ENV: 'win-gate'}):
                r1 = fifo_lock.enter(folder, 'r1', False)
            self.addCleanup(fifo_lock.leave, r1)
            self.assertEqual(self.labels('win-gate'), [('s0', True), ('s1', True), ('r1', False)])
            fifo_lock.leave(s0)
            self.assertEqual(self.labels('win-gate'), [('s1', True), ('r1', False)])

    def test_an_exclusive_run_waits_for_the_holders_runs_alone_and_then_lets_the_later_runs_in(self):
        hold = lambda mark: ['bash', '-c', f'echo {mark} >> "$0/order"; until [ -f "$0/release-{mark}" ]; do sleep 0.05; done',
                             self.tmp.name]
        runs = [self.start('win-gate', f'g{n}', *hold(f'g{n}')) for n in range(2)]
        until(lambda: sorted(self.order()) == ['g0', 'g1'])
        runs.append(self.start('--exclusive', 'win-gate', 'install', 'bash', '-c', 'echo install >> "$0/order"',
                               self.tmp.name))
        until(lambda: len(self.labels('win-gate')) == 3)
        runs.append(self.start('win-gate', 'g2', *hold('g2')))
        until(lambda: len(self.labels('win-gate')) == 4)
        self.assertEqual(self.labels('win-gate')[2:], [('install', False), ('g2', False)])
        done = subprocess.run([sys.executable, '-I', str(FIFO), 'status'], env=self.env, capture_output=True, text=True,
                              timeout=30)
        self.assertRegex(done.stdout, r'  waits at 3: install since \S+ \(pid \d+, exclusive\)')
        (self.dir / 'release-g0').touch()
        until(lambda: len(self.labels('win-gate')) == 3)
        self.assertEqual(self.labels('win-gate'), [('g1', True), ('install', False), ('g2', False)])
        (self.dir / 'release-g1').touch()
        until(lambda: len(self.order()) == 4)
        self.assertEqual(self.order()[2:], ['install', 'g2'])
        (self.dir / 'release-g2').touch()
        for proc in runs:
            self.assertEqual(proc.wait(60), 0)

    def held(self, path, age=60):
        """Marks the ticket at path admitted age seconds ago, as wait() does for a lock in BY_LOAD."""
        marker = path.with_name(path.name + '.held')
        marker.touch()
        os.utime(marker, (time.time() - age,) * 2)
        return marker

    def admits(self, path, load):
        """Whether one poll of wait() admits the gate ticket at path under that 1-min load, with LOAD_MAX 4."""
        with mock.patch.object(fifo_lock.os, 'getloadavg', return_value=(load, load, load)), \
                mock.patch.dict(os.environ, {'AAC_LOCK_LOAD_MAX': '4', 'AAC_LOCK_ADMIT_S': '30'}):
            return fifo_lock.wait('gate', self.dir, path, path.name, None, stop=lambda: True) is not None

    def test_the_head_gate_waiter_is_admitted_while_the_load_is_below_load_max(self):
        self.held(self.ticket('g0'))
        g1 = self.ticket('g1')
        self.assertTrue(self.admits(g1, 3.9))
        self.assertTrue(g1.with_name(g1.name + '.held').exists())
        self.assertEqual(self.labels('gate'), [('g0', True), ('g1', True)])

    def test_the_head_gate_waiter_waits_while_the_load_is_at_or_above_load_max(self):
        self.held(self.ticket('g0'))
        g1 = self.ticket('g1')
        self.assertFalse(self.admits(g1, 4.0))
        self.assertFalse(self.admits(g1, 9.0))
        self.assertFalse(g1.with_name(g1.name + '.held').exists())
        self.assertEqual(self.labels('gate'), [('g0', True), ('g1', False)])

    def test_a_gate_waiter_is_admitted_whatever_the_load_while_nothing_holds(self):
        g0 = self.ticket('g0')
        self.assertTrue(self.admits(g0, 100.0))
        self.assertEqual(self.labels('gate'), [('g0', True)])

    def test_a_second_gate_admission_waits_admit_s_after_the_newest(self):
        self.held(self.ticket('g0'), age=120)
        g1 = self.held(self.ticket('g1'), age=1)
        g2 = self.ticket('g2')
        self.assertFalse(self.admits(g2, 0.0))
        os.utime(g1, (time.time() - 31,) * 2)
        self.assertTrue(self.admits(g2, 0.0))

    def test_a_gate_waiter_behind_the_head_waiter_is_not_admitted(self):
        self.held(self.ticket('g0'))
        self.ticket('g1')
        g2 = self.ticket('g2')
        self.assertFalse(self.admits(g2, 0.0))
        self.assertEqual(self.labels('gate'), [('g0', True), ('g1', False), ('g2', False)])

    def test_an_exclusive_gate_ticket_is_admitted_alone(self):
        g0 = self.ticket('g0')
        g0_held = self.held(g0)
        install = self.ticket('install', exclusive=True)
        g1 = self.ticket('g1')
        self.assertFalse(self.admits(install, 0.0))
        g0.unlink()
        g0_held.unlink()
        self.assertTrue(self.admits(install, 100.0))
        os.utime(install.with_name(install.name + '.held'), (time.time() - 60,) * 2)
        self.assertFalse(self.admits(g1, 0.0))
        self.assertEqual(self.labels('gate'), [('install', True), ('g1', False)])

    def test_a_gate_ticket_of_an_older_fifo_lock_keeps_no_waiter_waiting(self):
        self.ticket('old', by_load=False).write_text(json.dumps(dict(pid=os.getpid(), label='old', since='x')),
                                                     encoding='utf-8')
        g1 = self.ticket('g1')
        self.assertEqual(self.labels('gate'), [('old', True), ('g1', False)])
        self.assertTrue(self.admits(g1, 0.0))

    def test_a_dead_gate_holder_s_marker_is_removed_with_its_ticket(self):
        ticket = self.foreign_ticket('gone', flock=True)
        marker = self.held(ticket)
        self.assertEqual(self.labels('gate'), [])
        self.assertFalse(ticket.exists())
        self.assertFalse(marker.exists())

    def test_a_gate_ticket_leaves_with_its_marker(self):
        with mock.patch.dict(os.environ, {'AAC_LOCK_LOAD_MAX': '4', 'AAC_LOCK_ADMIT_S': '30'}):
            # Under the gate this process is a holder's command, which held() lets through without a ticket.
            os.environ.pop('LOCK_HELD_gate', None)
            with fifo_lock.held('gate', 'g0', self.dir):
                self.assertEqual(len(list((self.dir / 'gate.queue').glob('*.held'))), 1)
        self.assertEqual([p.name for p in (self.dir / 'gate.queue').iterdir()], ['.lock'])

    def test_exclusive_and_yield_together_are_a_usage_error(self):
        done = subprocess.run([sys.executable, '-I', str(FIFO), 'run', '--exclusive', '--yield', 'gate', 'x', 'true'],
                              env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 2)
        self.assertIn('usage: fifo_lock.py run [--yield | --exclusive]', done.stderr)
        self.assertEqual(self.labels('gate'), [])

    def test_a_ticket_of_a_dead_pid_is_removed(self):
        queue = self.dir / 'gpu.queue'
        queue.mkdir()
        ticket = queue / f'{time.time_ns():020d}-{dead_pid()}'
        ticket.write_text(json.dumps(dict(pid=0, label='gone', since='2026-11-17T07:00:00Z')), encoding='utf-8')
        done = subprocess.run(['bash', str(SCRIPT), 'probe', 'true'], env=self.env, capture_output=True, text=True,
                              timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertFalse(ticket.exists())

    def foreign_ticket(self, label, name='gate', **fields):
        """A ticket of name's lock named by a live process that holds no lock on it."""
        folder = self.dir / f'{name}.queue'
        folder.mkdir(exist_ok=True)
        path = folder / f'{time.time_ns():020d}-{os.getppid()}'
        path.write_text(json.dumps(dict(pid=os.getppid(), label=label, since='2026-12-07T00:00:00Z', **fields)), encoding='utf-8')
        return path

    def test_a_flock_ticket_nobody_locks_is_removed_though_its_pid_lives(self):
        ticket = self.foreign_ticket('reused', flock=True)
        self.assertEqual(self.labels('gate'), [])
        self.assertFalse(ticket.exists())

    def test_a_ticket_without_flock_of_a_live_pid_stays(self):
        ticket = self.foreign_ticket('older', 'win-gate')
        self.assertEqual(self.labels('win-gate'), [('older', True)])
        self.assertTrue(ticket.exists())

    def test_a_running_holder_s_flock_ticket_stays(self):
        holder = self.start('gate', 'holder', *self.blocker('holder'))
        until(lambda: self.order() == ['holder'])
        for _ in range(3):
            [ticket] = fifo_lock.queue('gate', self.dir)
            self.assertEqual((ticket['label'], ticket['holding'], ticket['flock']), ('holder', True, True))
        (self.dir / 'release').touch()
        self.assertEqual(holder.wait(60), 0)
        self.assertEqual(self.labels('gate'), [])

    def test_a_yielding_win_gate_holder_yields_to_a_waiter_but_not_to_a_holder_of_the_other_slot(self):
        command = ['bash', '-c', 'echo y >> "$0/order"; [ "$(grep -c y "$0/order")" -ge 2 ] && exit 0; '
                                 'while :; do sleep 0.05; done', self.tmp.name]
        hold = lambda mark: ['bash', '-c', f'echo {mark} >> "$0/order"; until [ -f "$0/release-{mark}" ]; do sleep 0.05; done',
                             self.tmp.name]
        err = self.dir / 'yield.err'
        yielder = self.start('--yield', 'win-gate', 'gate mac gm', *command, out=err)
        until(lambda: self.order() == ['y'])
        g1 = self.start('win-gate', 'g1', *hold('g1'))
        until(lambda: self.order() == ['y', 'g1'])
        time.sleep(3 * fifo_lock.POLL_S)
        self.assertNotIn('yields', err.read_text(encoding='utf-8'))
        self.assertEqual(self.labels('win-gate'), [('gate mac gm', True), ('g1', True)])
        g2 = self.start('win-gate', 'g2', *hold('g2'))
        until(lambda: 'lock win-gate: gate mac gm yields to g2' in err.read_text(encoding='utf-8'))
        until(lambda: self.order() == ['y', 'g1', 'g2'])
        until(lambda: self.labels('win-gate') == [('g1', True), ('g2', True), ('gate mac gm', False)])
        (self.dir / 'release-g1').touch()
        self.assertEqual(yielder.wait(60), 0)
        self.assertEqual(self.order(), ['y', 'g1', 'g2', 'y'])
        self.assertIn('lock win-gate: gate mac gm resumes', err.read_text(encoding='utf-8'))
        (self.dir / 'release-g2').touch()
        self.assertEqual((g1.wait(60), g2.wait(60)), (0, 0))
        self.assertEqual(self.labels('win-gate'), [])

    def test_a_holder_of_the_lock_runs_without_queueing(self):
        self.start('gpu', 'holder', *self.blocker('holder'))
        until(lambda: self.order() == ['holder'])
        done = subprocess.run(['bash', str(SCRIPT), 'probe', 'true'], env=dict(self.env, LOCK_HELD_gpu='1'),
                              capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.labels(), [('holder', True)])

    def test_a_waiter_names_the_holder_and_status_lists_both(self):
        holder = self.start('gpu', 'gate:other-checkout', *self.blocker('holder'))
        until(lambda: self.order() == ['holder'])
        err = self.dir / 'waiter.err'
        with open(err, 'w', encoding='utf-8') as stream:
            waiter = subprocess.Popen(['bash', str(SCRIPT), 'probe', 'true'], env=self.env, stderr=stream)
        self.addCleanup(lambda: (waiter.kill(), waiter.wait()))
        until(lambda: 'lock gpu: probe waits at position 2 for gate:other-checkout since ' in err.read_text(encoding='utf-8'))
        done = subprocess.run([sys.executable, '-I', str(FIFO), 'status'], env=self.env, capture_output=True, text=True,
                              timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn('  holds: gate:other-checkout since ', done.stdout)
        self.assertIn('  waits at 2: probe since ', done.stdout)
        (self.dir / 'release').touch()
        self.assertEqual(waiter.wait(60), 0)
        self.assertEqual(holder.wait(60), 0)

    def test_a_yielding_holder_stops_for_a_waiter_and_runs_again_after_it(self):
        # The first run of the command waits to be stopped; the second ends.
        command = ['bash', '-c', 'echo y >> "$0/order"; [ "$(grep -c y "$0/order")" -ge 2 ] && exit 0; '
                                 'while :; do sleep 0.05; done', self.tmp.name]
        err = self.dir / 'yield.err'
        yielder = self.start('--yield', 'gpu', 'devconsole:tree', *command, out=err)
        until(lambda: self.order() == ['y'])
        other = self.start('gpu', 'gate:x', 'bash', '-c', 'echo x >> "$0/order"', self.tmp.name)
        self.assertEqual(other.wait(60), 0)
        self.assertEqual(yielder.wait(60), 0)
        self.assertEqual(self.order(), ['y', 'x', 'y'])
        self.assertIn('lock gpu: devconsole:tree yields to gate:x', err.read_text(encoding='utf-8'))
        self.assertIn('lock gpu: devconsole:tree resumes', err.read_text(encoding='utf-8'))
        self.assertEqual(self.labels(), [])

    def test_a_ticket_written_after_the_clock_went_back_queues_behind_the_holder(self):
        folder = self.dir / 'gpu.queue'
        with mock.patch.object(fifo_lock.time, 'time_ns', return_value=2_000_000):
            fifo_lock.enter(folder, 'first', False)
        with mock.patch.object(fifo_lock.time, 'time_ns', return_value=1_000_000):
            fifo_lock.enter(folder, 'second', False)
        self.assertEqual(self.labels(), [('first', True), ('second', False)])

    def test_a_file_in_the_queue_that_is_no_ticket_is_left_out(self):
        folder = self.dir / 'gpu.queue'
        folder.mkdir()
        (folder / '.DS_Store').write_bytes(b'')
        fifo_lock.enter(folder, 'mine', False)
        self.assertEqual(self.labels(), [('mine', True)])

    def test_a_waiter_whose_stop_turns_true_leaves_the_queue_without_the_lock(self):
        self.start('land', 'holder', *self.blocker('holder'))
        until(lambda: self.order() == ['holder'])
        polls = []
        with fifo_lock.held('land', 'waiter', self.dir, stop=lambda: polls.append(1) or len(polls) == 2) as waited:
            self.assertIsNone(waited)
            self.assertEqual(self.labels('land'), [('holder', True)])
        self.assertEqual(len(polls), 2)

    def test_a_stopped_yielding_run_kills_a_command_that_ignores_sigterm_and_then_leaves(self):
        command = ['bash', '-c', 'trap "" TERM; echo $$ > "$0/child"; while :; do sleep 0.05; done', self.tmp.name]
        quick = f'import sys; sys.path.insert(0, {str(PLATFORM)!r}); import fifo_lock; fifo_lock.STOP_S = 1; ' \
                'sys.exit(fifo_lock.main(sys.argv[1:]))'
        wrapper = subprocess.Popen([sys.executable, '-I', '-c', quick, 'run', '--yield', 'gpu', 'devconsole:x', *command],
                                   env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(lambda: (wrapper.kill(), wrapper.wait()))
        until(lambda: (self.dir / 'child').is_file() and (self.dir / 'child').read_text(encoding='utf-8').strip())
        child = int((self.dir / 'child').read_text(encoding='utf-8'))
        self.addCleanup(lambda: subprocess.run(['kill', '-KILL', f'-{child}'], stderr=subprocess.DEVNULL))
        wrapper.send_signal(signal.SIGTERM)
        self.assertEqual(wrapper.wait(20), 128 + signal.SIGTERM)
        self.assertRaises(ProcessLookupError, os.kill, child, 0)
        self.assertEqual(self.labels(), [])


    def test_a_signal_while_the_command_starts_stops_it(self):
        command = ['bash', '-c', 'trap "" TERM; while :; do sleep 0.05; done', self.tmp.name]
        # SIGTERM lands after the child started and before run() has it.
        racing = f'import os, signal, subprocess, sys; sys.path.insert(0, {str(PLATFORM)!r}); import fifo_lock; fifo_lock.STOP_S = 1\n' \
                 'real = subprocess.Popen\n' \
                 'def popen(*a, **k):\n' \
                 '    child = real(*a, **k); os.kill(os.getpid(), signal.SIGTERM); return child\n' \
                 'fifo_lock.subprocess.Popen = popen\n' \
                 'sys.exit(fifo_lock.main(sys.argv[1:]))'
        wrapper = subprocess.run([sys.executable, '-I', '-c', racing, 'run', '--yield', 'gpu', 'devconsole:x', *command],
                                 env=self.env, capture_output=True, timeout=30)
        # The child holds the wrapper's stdout: run() returning at all (no TimeoutExpired) means it is gone.
        self.assertEqual(wrapper.returncode, 128 + signal.SIGTERM)
        self.assertEqual(self.labels(), [])

if __name__ == '__main__':
    unittest.main()
