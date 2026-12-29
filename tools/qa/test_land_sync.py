"""land.py in a checkout with the private sources: the branch is checked before it queues, and GitHub follows after the landing."""
from pathlib import Path
import subprocess
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from land_case import LandCase  # noqa: E402

HELD = 'private'
SYNC = '''import os, subprocess, sys
from pathlib import Path
ctl = Path(os.environ['LAND_STUB_CTL'])
head = subprocess.run(['git', 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
with open(ctl / 'sync', 'a') as f: f.write(sys.argv[1] + ' ' + head + '\\n')
if (ctl / ('no-' + sys.argv[1])).exists(): sys.exit('SYNC REFUSED: a private file')
'''


class LandSyncTest(LandCase):
    def setUp(self):
        super().setUp()
        self.write(self.main, 'private/qa-tools/repo_sync.py', SYNC)
        self.write(self.main, f'{HELD}/art.txt', 'art\n')
        self.held_private = self.commit(self.main, 'private')

    def sync(self):
        path = self.ctl / 'sync'
        return [line.split() for line in path.read_text(encoding='utf-8').splitlines()] if path.exists() else []

    def test_a_branch_that_may_not_be_public_never_queues(self):
        (self.ctl / 'no-check').touch()
        result = self.land()
        self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
        self.assertIn('LAND REFUSED: SYNC REFUSED: a private file', result.stderr)
        self.assertEqual((self.calls(), self.git(self.main, 'rev-parse', 'main')), ([], self.held_private))

    def test_github_follows_a_landing_and_a_failed_push_leaves_it_landed(self):
        (self.ctl / 'no-push').touch()
        result = self.land()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        landed = self.git(self.main, 'rev-parse', 'main')
        self.assertEqual(self.git(self.main, 'log', '-1', '--format=%s', landed), 'feature')
        self.assertEqual([step for step, _ in self.sync()], ['check', 'push'])
        self.assertEqual(self.sync()[0][1], landed)
        self.assertTrue((self.ctl / 'notified').exists())


if __name__ == '__main__':
    unittest.main()
