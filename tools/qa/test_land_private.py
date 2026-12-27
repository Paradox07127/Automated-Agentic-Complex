"""land.py: the commits of a worktree's private repository land together with its branch, or neither moves."""
import os
from pathlib import Path
import signal
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate  # noqa: E402
from gate_daemon import clone_private  # noqa: E402
from land_case import LandCase  # noqa: E402


class LandPrivateTest(LandCase):
    def test_commits_of_the_worktrees_private_land_with_it_and_were_gated(self):
        live, own, _, mine = self.private()
        # Another session moved the private repository and has an uncommitted change there.
        self.write(live, 'third.txt', 'landed\n')
        self.commit(live, 'another')
        self.write(live, 'other.txt', 'being edited\n')
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([call['private'] for call in self.calls()], ['new\n'])
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        self.assertEqual(self.git(live, 'log', '--format=%s', 'main').splitlines(), ['private change', 'another', 'private base'])
        self.assertEqual((live / 'mine.txt').read_text(encoding='utf-8'), 'new\n')
        self.assertEqual((live / 'other.txt').read_text(encoding='utf-8'), 'being edited\n')
        self.assertFalse((self.lb / 'private').exists())
        # Landed already: nothing private is left to go with the next request.
        self.write(self.wt, 'feature.txt', 'more\n')
        self.commit(self.wt, 'more')
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn('private landed', result.stdout)

    def test_neither_repository_moves_when_one_cannot(self):
        live, own, base, _ = self.private()

        def red():
            (self.ctl / 'red-file').write_text('feature.txt', encoding='utf-8')
            return 1

        def edited():
            (self.ctl / 'red-file').unlink()
            self.write(live, 'mine.txt', 'being edited\n')
            return 4

        def conflict():
            self.commit(live, 'another')
            return 2

        def uncommitted():
            self.write(own, 'forgotten.txt', 'x\n')
            return 4

        for case in (red, edited, conflict, uncommitted):
            with self.subTest(case=case.__name__):
                code = case()
                before = self.git(live, 'rev-parse', 'main')
                result = self.land()
                self.assertEqual(result.returncode, code, result.stdout + result.stderr)
                self.assertEqual(self.git(live, 'rev-parse', 'main'), before)
                self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_file_in_mains_way_stops_the_landing_before_either_repository_moves(self):
        live, _, base, _ = self.private()
        self.between(live, f'touch "{self.ctl.as_posix()}/moved"')
        self.write(self.main, 'feature.txt', 'of another session\n')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertFalse((self.ctl / 'moved').exists())
        self.assertEqual(self.git(live, 'rev-parse', 'main'), base)

    def test_what_another_session_commits_between_the_two_merges_stays(self):
        live, _, _, mine = self.private()
        self.between(live, f'echo x > hers.txt; git add hers.txt; git commit -q -m hers; echo x > "{self.main.as_posix()}/feature.txt"')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertIn(mine[:12], result.stderr)
        self.assertEqual(self.git(live, 'log', '--format=%s', 'main').splitlines(), ['hers', 'private change', 'private base'])
        # The next run, of any branch, brings main after it once it can move.
        (self.main / 'feature.txt').unlink()
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        result = self.land(checkout=other)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.git(self.main, 'log', '--format=%s', 'main').splitlines(), ['other', 'feature', 'base'])

    @unittest.skipIf(os.name == 'nt', 'Git Bash cannot signal a native parent with POSIX signals')
    def test_a_landing_stopped_between_the_two_merges_leaves_both_or_is_finished_by_the_next(self):
        live, own, _, mine = self.private()
        land = '$(ps -o ppid= -p $PPID)'
        self.between(live, f'kill -TERM {land}')
        self.land()
        self.assertEqual(self.git(live, 'rev-parse', 'main'), mine)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        self.write(own, 'mine.txt', 'newer\n')
        self.commit(own, 'second private change')
        self.write(self.wt, 'feature.txt', 'more\n')
        self.commit(self.wt, 'more')
        self.between(live, f'kill -KILL {land}')
        self.assertEqual(self.land().returncode, -signal.SIGKILL)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)
        other, _ = self.worktree('other', {'other.txt': 'other\n'})
        result = self.land(checkout=other)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.git(self.main, 'log', '--format=%s', 'main').splitlines(), ['other', 'more', 'feature', 'base'])

    def test_a_file_git_ignores_in_the_private_repository_is_not_replaced(self):
        live, own, base, _ = self.private()
        self.write(live, '.git/info/exclude', 'dist/\n')
        self.write(live, 'dist/report.txt', 'hours of work\n')
        self.write(own, 'dist/report.txt', 'mine\n')
        self.git(own, 'add', '-f', 'dist/report.txt')
        self.git(own, 'commit', '-q', '-m', 'report')
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertEqual((live / 'dist/report.txt').read_text(encoding='utf-8'), 'hours of work\n')
        self.assertEqual(self.git(live, 'rev-parse', 'main'), base)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.base)

    def test_a_private_commit_that_landed_while_the_request_waited_is_no_conflict(self):
        live, _, _, mine = self.private()
        release = self.hold_land_lock()
        land = self.queued(self.wt)
        self.write(live, 'third.txt', 'landed\n')
        self.commit(live, 'another')
        self.git(live, 'fetch', '-q', str(self.wt / 'private'), 'HEAD')
        self.git(live, 'cherry-pick', 'FETCH_HEAD')
        release()
        [(code, out)] = self.finish(land)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.git(self.main, 'rev-parse', 'main'), self.work)

    def test_a_clone_of_the_private_repository_holds_its_main_alone_and_tells_what_changed_since(self):
        live, _, base, _ = self.private()
        old = time.time() - 1000
        for name in ('mine.txt', 'other.txt', 'gate-suites.json'):
            os.utime(live / name, (old, old))
        self.write(live, 'other.txt', 'being edited\n')
        self.write(live, 'wip.txt', 'being written\n')
        self.git(self.main, 'worktree', 'add', '-q', '--detach', str(self.tmp / 'fresh'), 'main')
        own = self.tmp / 'fresh/private'
        self.assertEqual(clone_private(live, own), base)
        self.assertEqual(self.git(own, 'status', '--porcelain'), '')
        self.assertEqual((own / 'other.txt').read_text(encoding='utf-8'), 'old\n')
        self.assertEqual((live / 'other.txt').read_text(encoding='utf-8'), 'being edited\n')
        self.assertLess((own / 'mine.txt').stat().st_mtime, time.time() - 900)
        # Landed later than main's commit was made: no change of this checkout.
        os.utime(own / 'other.txt')
        self.write(own, 'new.txt', 'new\n')
        self.git(own, 'rm', '-q', 'mine.txt')
        self.git(own, 'commit', '-q', '-m', 'removed')
        doc = {'suites': {'a': {'paths': [f'{own.name}/']}}}
        self.assertEqual(gate.private_changes(self.tmp / 'fresh', doc, 'main'), {f'{own.name}/mine.txt', f'{own.name}/new.txt'})


if __name__ == '__main__':
    unittest.main()
