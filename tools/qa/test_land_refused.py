"""land.py: what it refuses, and how it finds the request or the main that a red suite belongs to."""
import os
from pathlib import Path
import shutil
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from land_case import LandCase  # noqa: E402


class LandRefusedTest(LandCase):
    def test_a_branch_with_a_merge_commit_is_refused(self):
        self.worktree('other', {'other.txt': 'other\n'})
        self.git(self.wt, 'merge', '-q', '-m', 'merge other', 'other')
        merge = self.git(self.wt, 'rev-parse', 'HEAD')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertIn(merge[:12], result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_green_probe_cannot_land_a_prefix_that_fails_another_suite(self):
        # The last request hides an earlier failure from the initial gate. Probing just web-unit misses it.
        early, _ = self.worktree('early', {'early-failure.txt': 'red\n'})
        late, _ = self.worktree('late', {'bad.txt': 'red\n'})
        release = self.hold_land_lock()
        lands = self.queued(self.wt), self.queued(early), self.queued(late)
        (self.ctl / 'red-file').write_text('bad.txt', encoding='utf-8')
        release()
        first, second, third = self.finish(*lands)
        self.assertEqual((first[0], second[0], third[0]), (0, 1, 1), (first, second, third))
        self.assertIn('LAND RED: repo-scan with early', second[1])
        self.assertIn('LAND RED: web-unit with late', third[1])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)

    def test_a_dirty_worktree_or_the_main_checkout_is_refused(self):
        self.write(self.wt, 'feature.txt', 'edited\n')
        for checkout in (self.wt, self.main):
            with self.subTest(checkout=checkout):
                result = self.land(checkout=checkout)
                self.assertEqual(result.returncode, 4)
                self.assertIn('LAND REFUSED', result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_an_ignored_file_beside_tracked_files_of_its_kind_is_refused(self):
        # .git/info/exclude ignores by name: a new schemas/chatgpt-auth.json once stayed out of its commit.
        self.write(self.main, '.git/info/exclude', 'secret.json\nbuild/\n')
        self.write(self.wt, 'schemas/a.json', '{}\n')
        self.commit(self.wt, 'schemas')
        self.write(self.wt, 'schemas/secret.json', '{}\n')
        self.write(self.wt, 'build/out.json', '{}\n')
        self.write(self.main, '.git/info/exclude', 'secret.json\nbuild/\nlocal.json\n')
        self.write(self.main, 'schemas/local.json', '{}\n')
        self.write(self.wt, 'schemas/local.json', '{}\n')
        result = self.land()
        self.assertEqual(result.returncode, 4)
        self.assertIn('schemas/secret.json', result.stderr)
        self.assertNotIn('build/out.json', result.stderr)
        self.assertNotIn('schemas/local.json', result.stderr)
        self.assertEqual(self.calls(), [])

    def test_a_pass_without_a_dev_receipt_for_the_commit_is_not_merged(self):
        (self.ctl / 'no-receipt').touch()
        result = self.land()
        self.assertEqual(result.returncode, 4)
        self.assertIn('GATE PASS', result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_pass_with_all_suites_skipped_cannot_land(self):
        (self.ctl / 'empty').touch()
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertIn('no dev suite ran', result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_stack_that_moves_during_its_gate_is_not_landed(self):
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'move-stack').touch()
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 4, out)
        self.assertNotIn('LANDED', out)
        self.assertIn('LAND REFUSED', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
        self.assertEqual(self.git(self.wt, 'rev-parse', 'HEAD'), self.work)

    def test_a_land_batch_path_that_is_not_lands_own_worktree_is_refused_and_left_alone(self):
        self.write(self.main, 'shared.txt', 'edited in main\n')

        def directory():
            self.write(self.lb, 'note.txt', 'mine\n')
            return lambda: self.assertEqual((self.lb / 'note.txt').read_text(encoding='utf-8'), 'mine\n')

        def session_worktree():
            self.git(self.main, 'worktree', 'add', '-q', '-b', 'worktree-land-batch', str(self.lb), 'main')
            self.write(self.lb, 'shared.txt', 'session edit\n')
            return lambda: (self.assertEqual((self.lb / 'shared.txt').read_text(encoding='utf-8'), 'session edit\n'),
                            self.assertEqual(self.git(self.lb, 'branch', '--show-current'), 'worktree-land-batch'),
                            self.assertEqual(self.git(self.lb, 'rev-parse', 'HEAD'), self.base))

        for case in (directory, session_worktree):
            with self.subTest(case=case.__name__):
                intact = case()
                result = self.land()
                self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
                self.assertIn(f'LAND REFUSED: {self.lb}', result.stderr)
                self.assertNotIn(self.lb, self.checkouts())
                self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)
                self.assertEqual(self.git(self.main, 'branch', '--show-current'), 'main')
                self.assertEqual((self.main / 'shared.txt').read_text(encoding='utf-8'), 'edited in main\n')
                self.assertEqual(self.git(self.wt, 'rev-parse', 'HEAD'), self.work)
                intact()
            if case is session_worktree:
                self.git(self.main, 'worktree', 'remove', '--force', str(self.lb))
            shutil.rmtree(self.lb, ignore_errors=True)

    def test_a_stack_that_cannot_be_made_refuses_the_request(self):
        self.write(self.main, '.claude/worktrees', 'a file\n')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertIn('LAND REFUSED', result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_retried_red_runs_the_suites_skipped_behind_it_too(self):
        # web-ci is red once, and web-unit, red with this request, is skipped behind it in that run.
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        (self.ctl / 'red-once').write_text('web-ci', encoding='utf-8')
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        (self.ctl / 'skipped').write_text('web-unit', encoding='utf-8')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 1, out)
        self.assertNotIn('LANDED', out)
        self.assertIn('LAND RED', out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main', '--glob=refs/endfield/*'), self.base)

    def test_a_test_red_under_two_branches_runs_on_main_before_anything_else(self):
        # main itself is red: shared.txt is in it.
        (self.ctl / 'red-file').write_text('shared.txt', encoding='utf-8')
        self.assertEqual(self.land().returncode, 5)
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        before = len(self.calls())
        result = self.land(checkout=other)
        self.assertEqual(result.returncode, 5, result.stdout + result.stderr)
        batch, probe, again = self.calls()[before:]
        for run in (probe, again):
            self.assertEqual(run['head'], self.base)
            # A stored PASS of main would hide a test that the clock turned red.
            self.assertIn('--no-cache', run['argv'])
        self.assertIn('web-unit', result.stderr if os.name == 'nt' else (self.ctl / 'notified').read_text(encoding='utf-8'))

    def test_a_chance_red_of_main_alone_does_not_block_the_request(self):
        (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
        self.assertEqual(self.land().returncode, 1)
        (self.ctl / 'red-file').unlink()
        other, tip = self.worktree('other', {'other.txt': 'other\n'})
        # Red by chance in the batch and once more on main alone.
        (self.ctl / 'red-times').write_text('2 web-unit', encoding='utf-8')
        result = self.land(checkout=other)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), tip)
        logs = list((self.main / '.local/gate-daemon/flaky').glob('*/web-unit.log'))
        self.assertEqual([p.read_text(encoding='utf-8') for p in logs], ['red web-unit'])


if __name__ == '__main__':
    unittest.main()
