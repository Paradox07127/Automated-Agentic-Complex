"""progress.py on a step list in a temporary directory."""
import contextlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import progress  # noqa: E402


class ProgressTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='progress-test.'))
        self.addCleanup(shutil.rmtree, self.tmp)
        self.steps = self.tmp / 'steps.json'

    def write(self, *steps):
        self.steps.write_text(json.dumps(dict(title='夜班', steps=[dict(title=s['id'], status='todo', **s) for s in steps])), encoding='utf-8')

    def status(self):
        return {step['id']: step['status'] for step in json.loads(self.steps.read_text(encoding='utf-8'))['steps']}

    def test_workers_that_set_steps_at_the_same_time_lose_none(self):
        names = [f's{n}' for n in range(12)]
        self.write(*(dict(id=name) for name in names))
        runs = [subprocess.Popen([sys.executable, '-I', progress.__file__, str(self.steps), 'set', name, 'doing']) for name in names]
        self.assertEqual([run.wait() for run in runs], [0] * 12)
        self.assertEqual(self.status(), dict.fromkeys(names, 'doing'))

    def test_the_page_takes_landed_branches_as_done_but_not_a_landing_before_the_step_began(self):
        self.write(dict(id='new', branch='land/new', started='2026-01-01T10:00:00Z'),
                   dict(id='again', branch='land/again', started='2026-01-01T10:00:00Z'), dict(id='<b>'))
        landed = self.tmp / '.local/gate-daemon/landed.jsonl'
        landed.parent.mkdir(parents=True)
        landed.write_text(''.join(json.dumps(dict(at=at, branch=branch, tip='a' * 40)) + '\n' for at, branch in (
            ('2026-01-01T11:00:00Z', 'land-new'), ('2026-01-01T09:00:00Z', 'land-again'))), encoding='utf-8')
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertTrue(progress.page(self.steps, self.tmp))
        self.assertEqual(self.status(), {'new': 'done', 'again': 'todo', '<b>': 'todo'})
        self.assertIn('做完 1 / 3 步', out.getvalue())
        self.assertIn('约要 2.0 小时', out.getvalue())
        self.assertIn('<li>&lt;b&gt;</li>', (self.tmp / 'progress.html').read_text(encoding='utf-8'))

    def test_a_step_begun_again_after_its_landing_stays_open(self):
        self.write(dict(id='a', branch='land/a', started='2026-01-01T10:00:00Z'))
        landed = self.tmp / '.local/gate-daemon/landed.jsonl'
        landed.parent.mkdir(parents=True)
        landed.write_text(json.dumps(dict(at='2026-01-01T11:00:00Z', branch='land-a', tip='a' * 40)) + '\n', encoding='utf-8')
        with contextlib.redirect_stdout(io.StringIO()):
            progress.page(self.steps, self.tmp)
            progress.main([str(self.steps), 'set', 'a', 'doing'])
            progress.page(self.steps, self.tmp)
        self.assertEqual(self.status(), {'a': 'doing'})


if __name__ == '__main__':
    unittest.main()
