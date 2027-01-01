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
FIFO = PLATFORM / 'fifo_lock.py'
sys.path.insert(0, str(PLATFORM))
import fifo_lock

# land.py sets it for the suites it runs: every ticket of these tests would be a first one.
os.environ.pop(fifo_lock.FIRST_ENV, None)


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


def limited(names):
    """The code of a fifo_lock.py with these limits at 1 s."""
    return f'import sys; sys.path.insert(0, {str(PLATFORM)!r}); import fifo_lock; fifo_lock.{names} = 1; ' \
           'sys.exit(fifo_lock.main(sys.argv[1:]))'


class FifoLock(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(leaves_no_process, self, self.tmp.name)
        self.dir = Path(self.tmp.name)
        # A command fifo_lock.py run starts (a gpu block's suites) has LOCK_HELD_<name>; these runs must queue.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('LOCK_HELD_')}
        self.env.update(AAC_LOCK_DIR=self.tmp.name, AAC_LOCK='gpu')

    def start(self, *argv):
        # Its own group, which also holds a command started without --yield.
        proc = subprocess.Popen([sys.executable, '-I', str(FIFO), 'run', *argv], env=self.env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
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

    def test_shared_tickets_hold_together_and_pass_nobody_who_waits_for_the_lock_alone(self):
        def ticket(label, shared):
            path = fifo_lock.enter(self.dir / 'runner-win.queue', label, False, shared)
            self.addCleanup(fifo_lock.leave, path)
            return path

        def holding():
            tickets = fifo_lock.queue('runner-win', self.dir)
            for held in (t for t in tickets if t['holding'] and not t.get('acquired')):
                fifo_lock.acquire(self.dir / 'runner-win.queue' / held['ticket'])
            return [t['label'] for t in tickets if t['holding']]
        first, second = ticket('a', True), ticket('b', True)
        self.assertEqual(holding(), ['a', 'b'])
        alone = ticket('alone', False)
        ticket('c', True)
        self.assertEqual(holding(), ['a', 'b'])
        fifo_lock.leave(first)
        self.assertEqual(holding(), ['b'])
        fifo_lock.leave(second)
        self.assertEqual(holding(), ['alone'])
        for label in ('d', 'e', 'f'):
            ticket(label, True)
        self.assertEqual(holding(), ['alone'])
        fifo_lock.leave(alone)
        self.assertEqual(holding(), ['c', 'd', 'e'])

    def test_a_ticket_nobody_locks_is_removed_though_its_pid_lives(self):
        folder = self.dir / 'gate.queue'
        folder.mkdir()
        ticket = folder / f'{time.time_ns():020d}-{os.getppid()}'
        ticket.write_text(json.dumps(dict(pid=os.getppid(), label='reused', since='2026-12-07T00:00:00Z')), encoding='utf-8')
        self.assertEqual(self.labels('gate'), [])
        self.assertFalse(ticket.exists())

    def test_a_stopped_run_kills_a_command_that_ignores_sigterm_and_then_leaves(self):
        command = ['bash', '-c', 'trap "" TERM; echo $$ > "$0/child"; while :; do sleep 0.05; done', self.tmp.name]
        for option in (['--yield'], []):
            with self.subTest(option=option):
                (self.dir / 'child').unlink(missing_ok=True)
                wrapper = subprocess.Popen([sys.executable, '-I', '-c', limited('STOP_S = fifo_lock.CLEANUP_S'), 'run',
                                            *option, 'gpu', 'devconsole:x', *command],
                                           env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self.addCleanup(lambda wrapper=wrapper: (wrapper.kill(), wrapper.wait()))
                until(lambda: (self.dir / 'child').is_file() and (self.dir / 'child').read_text(encoding='utf-8').strip())
                child = (self.dir / 'child').read_text(encoding='utf-8').strip()
                self.addCleanup(lambda child=child: subprocess.run(['kill', '-KILL', child], stderr=subprocess.DEVNULL))
                wrapper.send_signal(signal.SIGTERM)
                self.assertEqual(wrapper.wait(20), 128 + signal.SIGTERM)
                self.assertRaises(ProcessLookupError, os.kill, int(child), 0)
                self.assertEqual(self.labels(), [])

    def test_a_stopped_run_lets_a_command_without_yield_finish_its_cleanup(self):
        command = ['bash', '-c', 'trap "sleep 3; touch \\"$0/restored\\"; exit" TERM; touch "$0/up"; '
                                 'while :; do sleep 0.05; done', self.tmp.name]
        wrapper = subprocess.Popen([sys.executable, '-I', '-c', limited('STOP_S'), 'run', 'gpu', 'e2e', *command],
                                   env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        self.addCleanup(self.end, wrapper)
        until(lambda: (self.dir / 'up').is_file())
        wrapper.send_signal(signal.SIGTERM)
        self.assertEqual(wrapper.wait(20), 128 + signal.SIGTERM)
        self.assertTrue((self.dir / 'restored').is_file())

    def test_a_first_ticket_goes_ahead_of_all_who_wait_for_a_lock_nobody_holds(self):
        # Every run waits while the load is high.
        folder = self.dir / 'gate.queue'
        for label in ('a', 'b'):
            self.addCleanup(fifo_lock.leave, fifo_lock.enter(folder, label, False))
        with mock.patch.dict(os.environ, {fifo_lock.FIRST_ENV: 'gate'}):
            for label in ('first', 'second'):
                self.addCleanup(fifo_lock.leave, fifo_lock.enter(folder, label, False))
        self.assertEqual([label for label, _ in self.labels('gate')], ['first', 'second', 'a', 'b'])


class CheckoutLock(unittest.TestCase):
    """gate.py's checkout_lock in processes of their own: a run says `in`, and leaves when its `<label>.end` file comes."""
    RUN = f'''import sys, time
from pathlib import Path
sys.path.insert(0, {str(Path(__file__).resolve().parent)!r})
import gate
repo, profile, name = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
with gate.checkout_lock(repo, profile):
    (repo / f'{{name}}.in').touch()
    while not (repo / f'{{name}}.end').exists():
        time.sleep(0.05)
'''

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name).resolve()
        self.locks = self.repo / '.local/cache'
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('LOCK_HELD_')}

    def start(self, profile, name):
        proc = subprocess.Popen([sys.executable, '-I', '-c', self.RUN, str(self.repo), profile, name], env=self.env,
                                stdout=subprocess.DEVNULL)
        self.addCleanup(lambda: (proc.kill(), proc.wait()))
        return proc

    def inside(self, name):
        return (self.repo / f'{name}.in').exists()

    def end(self, proc, name):
        (self.repo / f'{name}.end').touch()
        self.assertEqual(proc.wait(30), 0)

    def waiting(self, name, label):
        return any(label in t['label'] and not t['holding'] for t in fifo_lock.queue(name, self.locks))

    def other(self, name):
        """Somebody else's turn of the lock; call it to leave."""
        path = fifo_lock.enter(self.locks / f'{name}.queue', 'somebody', False)
        self.addCleanup(fifo_lock.leave, path)
        until(lambda: any(t['holding'] and t['ticket'] == path.name for t in fifo_lock.queue(name, self.locks)))
        fifo_lock.acquire(path)
        return lambda: fifo_lock.leave(path)

    def test_a_run_that_queues_for_the_windows_host_leaves_its_checkout_to_the_local_ones(self):
        leave = self.other('runner-win')
        win = self.start('win-ci', 'win')
        until(lambda: self.waiting('runner-win', 'win-ci'))
        local = self.start('fast', 'local')
        until(lambda: self.inside('local'))
        self.end(local, 'local')
        self.assertFalse(self.inside('win'))
        leave()
        until(lambda: self.inside('win'))
        self.end(win, 'win')

    def test_its_turn_with_the_checkout_busy_goes_to_the_next_and_comes_again_ahead_of_the_others(self):
        local = self.start('fast', 'local')
        until(lambda: self.inside('local'))
        win = self.start('win-ci', 'win')
        until(lambda: any('win-ci' in t['label'] for name in self.locks.glob('checkout-*.queue')
                          for t in fifo_lock.queue(name.name.removesuffix('.queue'), self.locks)))
        leave = self.other('runner-win')
        late = fifo_lock.enter(self.locks / 'runner-win.queue', 'late', False)
        self.addCleanup(fifo_lock.leave, late)
        self.assertFalse(self.inside('win'))
        self.end(local, 'local')
        until(lambda: self.waiting('runner-win', 'win-ci'))
        leave()
        until(lambda: self.inside('win'))
        self.end(win, 'win')


if __name__ == '__main__':
    unittest.main()
