"""land.py: requests that queue, stack on each other and on a main that moves, or are stopped."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from land_case import LandCase  # noqa: E402


class LandStackTest(LandCase):
    def test_main_moving_during_the_gate_rebases_and_lands_in_the_second_round(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'move').write_text('1', encoding='utf-8')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 0, out)
        first, second = self.calls()
        moved = self.git(self.main, 'rev-parse', 'main^')
        self.assertEqual(first['head'], self.work)
        self.assertNotEqual(second['head'], self.work)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), second['head'])
        self.assertEqual(self.git(self.main, 'log', '-1', '--format=%s', moved), 'moved 1')
        self.assertIn(f'LANDED {moved[:12]}..{second["head"][:12]}', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'refs/endfield/green'), second['head'])
        self.assertEqual(self.git(self.wt, 'rev-parse', 'HEAD'), second['head'])

    def test_a_request_that_conflicts_with_an_earlier_one_in_the_stack_gets_exit_2_after_it_lands(self):
        self.write(self.wt, 'shared.txt', 'work side\n')
        work = self.commit(self.wt, 'work edit')
        wt2, _ = self.worktree('work2', {'shared.txt': 'work2 side\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(wt2)
        release()
        (code1, out1), (code2, out2) = self.finish(*lands)
        self.assertEqual((code1, code2), (0, 2), out1 + out2)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), work)
        self.assertIn('shared.txt', out2)

    def test_a_request_whose_worktree_moved_while_it_waited_is_refused(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        self.write(self.wt, 'feature.txt', 'newer\n')
        self.commit(self.wt, 'newer')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 4, out)
        self.assertIn('LAND REFUSED', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        self.assertEqual(self.checkouts(), [])

    def test_a_stopped_leader_leaves_no_gate_run_and_no_request(self):
        (self.ctl / 'hold').touch()
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        release()
        gate = self.held()
        if os.name != 'nt':
            self.addCleanup(lambda: subprocess.run(['kill', '-KILL', str(gate)], capture_output=True))
        land.terminate()
        [(code, out)] = self.finish(land)
        if os.name == 'nt':
            # TerminateProcess cannot run finally. The next leader removes the abandoned request.
            from land import fifo_lock
            self.assertFalse(fifo_lock.alive(gate))
            (self.ctl / 'hold').unlink()
            other, tip = self.worktree('other', {'other.txt': 'other\n'})
            result = self.land(checkout=other)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(self.git(self.main, 'rev-parse', 'main'), tip)
        else:
            self.assertEqual(code, 128 + signal.SIGTERM, out)
            self.assertRaises(ProcessLookupError, os.kill, gate, 0)
        self.assertEqual(list((self.main / '.local/land-queue').iterdir()), [])

    def test_a_request_stopped_while_the_leader_gates_does_not_land(self):
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        (self.ctl / 'hold').touch()
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(other)
        release()
        self.held()
        lands[1].terminate()
        self.finish(lands[1])
        (self.ctl / 'hold').unlink()
        [(code, out)] = self.finish(lands[0])
        self.assertEqual(code, 0, out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        [record] = (self.main / '.local/gate-daemon/landed.jsonl').read_text(encoding='utf-8').splitlines()
        self.assertEqual((json.loads(record)['session'], json.loads(record)['commits']), ('session-1', [self.work]))

    @unittest.skipIf(os.name == 'nt', 'TerminateProcess leaves the request, so the leader answers it')
    def test_a_refused_batch_leaves_no_answer_for_a_request_that_was_stopped(self):
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        (self.ctl / 'hold').touch()
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(other)
        release()
        self.held()
        lands[1].terminate()
        self.finish(lands[1])
        (self.ctl / 'move-stack').touch()
        (self.ctl / 'hold').unlink()
        [(code, out)] = self.finish(lands[0])
        self.assertEqual(code, 4, out)
        self.assertEqual(list((self.main / '.local/land-queue').iterdir()), [])

    def test_a_land_batch_branch_of_the_user_keeps_its_commits(self):
        self.git(self.main, 'branch', 'land-batch', self.work)
        other, tip = self.worktree('other', {'other.txt': 'other\n'})
        for checkout in (other, self.wt):
            result = self.land(checkout=checkout)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(self.git(self.main, 'rev-parse', 'land-batch'), self.work)
            # Deleted by hand, the stack is still registered with git.
            shutil.rmtree(self.lb)

    def test_a_conflict_in_a_generated_file_alone_is_generated_again(self):
        self.generator()
        first, _ = self.worktree('first', {'names.txt': 'a\nb\nd\nf\nh\nj\nl\nn\np\n',
                                           'agent/agentd/infra/plugins_generated.py': 'a b d f h j l n p\n'})
        second, _ = self.worktree('second', {'names.txt': 'b\nd\nf\nh\nj\nl\nn\np\nz\n',
                                             'agent/agentd/infra/plugins_generated.py': 'b d f h j l n p z\n'})
        third, _ = self.worktree('third', {'names.txt': 'b\nd\nf\nh\ni\nj\nl\nn\np\n',
                                           'agent/agentd/infra/plugins_generated.py': 'b d f h i j l n p\n'})
        # Stacked in one batch: a cherry-pick. The third comes after both: a rebase.
        release = self.hold_land_lock()
        lands = self.queued(first), self.queued(second)
        release()
        for code, out in self.finish(*lands):
            self.assertEqual(code, 0, out)
        result = self.land(checkout=third)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.main / 'agent/agentd/infra/plugins_generated.py').read_text(encoding='utf-8'),
                         'a b d f h i j l n p z\n')


if __name__ == '__main__':
    unittest.main()
