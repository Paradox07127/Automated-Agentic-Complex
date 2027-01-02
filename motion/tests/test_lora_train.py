"""The data side of lora/train.py. torch and kimodo are only in the trainer's own Python, so they are stand-ins here."""
import io
import json
import re
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parents[1]/'lora')]

STAND_INS = ('torch', 'torch.nn', 'torch.nn.functional', 'torch.nn.utils', 'torch.nn.utils.parametrize', 'backend_kimodo', 'kimodo', 'kimodo.constraints',
             'kimodo.geometry', 'kimodo.motion_rep', 'kimodo.motion_rep.stats', 'kimodo.skeleton', 'kimodo.skeleton.kinematics', 'text_encoder_multilingual')


class DatasetTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.dict(sys.modules, {name: mock.MagicMock() for name in STAND_INS}))
        sys.modules['torch.nn'].Module = sys.modules['torch'].nn.Module = type('Module', (), {})
        sys.modules.pop('train', None)
        import train
        self.train = train
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def dataset(self, *clips):
        """A dataset of (manifest row, rotations, root positions, fps or None for no such array) clips."""
        for i, (row, rotations, positions, fps) in enumerate(clips):
            np.savez(self.dir/f'{i}.npz', local_rot_mats=np.zeros((rotations, 30, 3, 3), 'f4'), root_positions=np.zeros((positions, 3), 'f4'),
                     **({'fps': fps} if fps else {}))
        (self.dir/'manifest.jsonl').write_text(''.join(json.dumps({'id': str(i), 'npz': f'{i}.npz', **clip[0]})+'\n' for i, clip in enumerate(clips)),
                                               encoding='utf-8')
        return self.dir

    def test_a_blank_caption_leaves_the_template_to_say_what_the_clip_shows(self):
        clips, skipped = self.train.read_dataset(self.dataset(({'caption': ' ', 'caption_template': ' walks '}, 2, 2, 30), ({'caption': None}, 2, 2, 30)))
        self.assertEqual(([clip['text'] for clip in clips], skipped), (['walks'], 1))

    def test_a_clip_that_would_train_at_a_wrong_speed_or_not_at_all_ends_the_run_by_name(self):
        for name, clip in {'60 fps': (2, 2, 60), 'no fps': (2, 2, None), 'unequal': (3, 2, 30), 'empty': (0, 0, 30)}.items():
            with self.subTest(name), self.assertRaisesRegex(SystemExit, '0.npz'):
                self.train.read_dataset(self.dataset(({'caption': 'walks'}, *clip)))

    def test_samples_are_written_only_into_a_new_dataset_and_only_when_each_prompt_is_a_good_one(self):
        class Backend:
            model_name, max_segments, constraints, min_steps, max_steps, default_steps, default_weights = 'none', 4, True, 1, 100, 50, (2.0, 2.0)
            made = []

            def __init__(self, *args):
                pass

            def generate(self, segments, seed, **rest):
                self.made.append((segments, seed))
                return {'local_rot_mats': np.zeros((1, 60, 30, 3, 3), 'f4'), 'root_positions': np.zeros((1, 60, 3), 'f4')}, 0, 0
        self.train.bk.KimodoBackend = Backend
        prompts, out = self.dir/'prompts.json', self.dir/'out'
        args = types.SimpleNamespace(prompts=prompts, text_model='', seeds=2, out=out)
        walk, bow = ({'prompt': prompt, 'seconds': 2} for prompt in ('walks', 'bows'))
        for bad in (None, {'prompt': 'walks', 'seconds': 99}, {'segments': [walk, bow]}):
            prompts.write_text(json.dumps([walk, bad]), encoding='utf-8')
            with self.subTest(bad), self.assertRaises((SystemExit, ValueError)):
                self.train.selfsample(args)
            self.assertEqual((Backend.made, out.exists()), ([], False))
        prompts.write_text(json.dumps([walk]), encoding='utf-8')
        with mock.patch('builtins.print'):
            self.train.selfsample(args)
        self.assertEqual(Backend.made, [([('walks', 60)], 0), ([('walks', 60)], 1)])
        self.assertEqual(len(self.train.read_dataset(out)[0]), 2)
        prompts.write_text(json.dumps([bow]), encoding='utf-8')
        with self.assertRaises(FileExistsError):
            self.train.selfsample(args)
        self.assertEqual({clip['text'] for clip in self.train.read_dataset(out)[0]}, {'walks'})
        args.out = self.dataset(({'caption': 'sits'}, 2, 2, 30))
        with self.assertRaises(FileExistsError):
            self.train.selfsample(args)
        self.assertEqual(self.train.read_dataset(args.out)[0][0]['text'], 'sits')
        prompts.write_text('[]', encoding='utf-8')
        args.out = self.dir/'none'
        with self.assertRaisesRegex(SystemExit, 'no prompts'):
            self.train.selfsample(args)
        self.assertFalse(args.out.exists())

    def test_an_option_that_cannot_train_is_refused_by_name(self):
        train, selfsample = (self.enterContext(mock.patch.object(self.train, name)) for name in ('train', 'selfsample'))

        def run(command, option, value):
            files = {'train': ('--data', 'd', '--text', 't', '--out', 'o'), 'selfsample': ('--prompts', 'p', '--text-model', 't', '--seeds', '1', '--out', 'o')}
            with mock.patch.object(sys, 'argv', ['train.py', command, *files[command], f'--{option}={value}']):
                self.train.main()
        for command, option, values in (('selfsample', 'seeds', ('0', '-1')), ('train', 'rank', ('0',)), ('train', 'batch', ('0',)), ('train', 'steps', ('0',)),
                                        ('train', 'retain-ratio', ('-3', '1.5', 'nan')), ('train', 'lr', ('0', 'inf')), ('train', 'alpha', ('0', 'nan')),
                                        ('train', 'oversample', ('2', '=2', 'walk=-1', 'walk=inf', 'walk=nan'))):
            for value in values:
                with self.subTest(option=option, value=value), mock.patch('sys.stderr', io.StringIO()) as error:
                    with self.assertRaises(SystemExit):
                        run(command, option, value)
                    self.assertIn(f'--{option}', error.getvalue())
        train.assert_not_called()
        selfsample.assert_not_called()
        run('train', 'retain-ratio', '0')
        run('train', 'oversample', 'a=b=2')
        self.assertEqual(train.call_args.args[0].oversample, [(re.compile('a=b', re.IGNORECASE), 2.0)])

    def test_resume_tells_when_an_older_trainer_wrote_the_checkpoint(self):
        self.train.torch.load.return_value = {'step': 1000}
        with self.assertRaisesRegex(SystemExit, 'older version'):
            self.train.train(types.SimpleNamespace(seed=0, out=self.dir, resume=True, lr_schedule='constant'))

    def test_a_failed_resume_write_keeps_the_training_history(self):
        log, write = self.dir/'train.jsonl', Path.write_text
        kept = '{"step": 500}\n{"step": 1000}\n'
        history = kept+'{"step": 1050}\n{"step":'
        log.write_text(history, encoding='utf-8')

        def half(path, text, **options):
            write(path, text[:len(text)//2], **options)
            raise OSError('disk full')
        with mock.patch.object(Path, 'write_text', half), self.assertRaisesRegex(OSError, 'disk full'):
            self.train.trim_log(log, 1000)
        self.assertEqual(log.read_text(encoding='utf-8'), history)
        self.train.trim_log(log, 1000)
        self.assertEqual(log.read_text(encoding='utf-8'), kept)

    def test_oversampling_that_leaves_no_clip_to_draw_ends_the_run_before_the_model_loads(self):
        data = self.dataset(({'caption': 'walks'}, 2, 2, 30), ({'caption': 'walks on'}, 2, 2, 30))
        self.train.torch.load.return_value = {'vecs': {self.train.text_key(t) for t in ('walks', 'walks on', *self.train.EVAL_PROMPTS)}}
        args = types.SimpleNamespace(data=data, text='text.pt', out=self.dir/'out', retain=None, resume=False, seed=0, lr_schedule='constant',
                                     oversample=[self.train.parse_oversample('walks=0')])
        with self.assertRaisesRegex(SystemExit, '--oversample'):
            self.train.train(args)
        self.train.bk.load_model.assert_not_called()
        self.assertFalse(args.out.exists())


if __name__ == '__main__':
    unittest.main()
