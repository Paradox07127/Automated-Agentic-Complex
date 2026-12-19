"""main_moved.py records each move of main that its reference-transaction hook sees."""
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import main_moved  # noqa: E402

SCRIPT = Path(__file__).resolve().parent / 'main_moved.py'


class MainMovedTest(unittest.TestCase):
    def setUp(self):
        self.repo = Path(tempfile.mkdtemp(prefix='main-moved-test.')).resolve()
        self.addCleanup(shutil.rmtree, self.repo)
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('config', 'commit.gpgsign', 'false')
        (self.repo / 'tools/qa').mkdir(parents=True)
        shutil.copyfile(SCRIPT, self.repo / 'tools/qa/main_moved.py')
        self.c1 = self.commit('one')
        hook = self.repo / '.git/hooks/reference-transaction'
        hook.write_text(main_moved.HOOK, encoding='utf-8')
        hook.chmod(0o755)
        self.landed = self.repo / '.local/gate-daemon/landed.jsonl'

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.repo), *args], capture_output=True, text=True, check=True).stdout.strip()

    def commit(self, subject):
        self.git('commit', '-q', '--allow-empty', '-m', subject)
        return self.git('rev-parse', 'HEAD')

    def records(self):
        return [json.loads(line) for line in self.landed.read_text(encoding='utf-8').splitlines()] if self.landed.exists() else []

    def test_an_unconditional_update_ref_records_the_tip_main_had(self):
        self.git('checkout', '-q', '-b', 'work')
        c2 = self.commit('two')
        self.git('update-ref', 'refs/heads/main', c2)
        [record] = self.records()
        self.assertEqual((record['base'], record['tip'], record['commits']), (self.c1, c2, [c2]))
        self.assertEqual((self.landed.parent / main_moved.TRIGGER).read_text(encoding='utf-8'), c2 + '\n')

    def test_an_update_that_leaves_main_where_it_was_is_no_move(self):
        c2 = self.commit('two')
        self.landed.unlink()
        self.git('update-ref', 'refs/heads/main', c2, c2)
        self.git('update-ref', 'refs/heads/main', c2)
        self.assertEqual(self.records(), [])

    def test_a_move_is_recorded_when_ps_cannot_run(self):
        self.git('checkout', '-q', '-b', 'work')
        c2 = self.commit('two')
        run = subprocess.run

        def no_ps(argv, **kw):
            if argv[0] == 'ps':
                raise PermissionError('ps')
            return run(argv, **kw)
        cwd = os.getcwd()
        os.chdir(self.repo)
        self.addCleanup(os.chdir, cwd)
        with mock.patch.object(main_moved.subprocess, 'run', no_ps), \
                mock.patch.object(sys, 'stdin', io.StringIO(f'{self.c1} {c2} refs/heads/main\n')):
            self.assertEqual(main_moved.main('committed'), 0)
        [record] = self.records()
        self.assertEqual((record['base'], record['tip'], record['processes']), (self.c1, c2, []))


if __name__ == '__main__':
    unittest.main()
