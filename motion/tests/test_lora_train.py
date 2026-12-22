"""lora/train.py's service and selfsample, taken from the source because train.py needs torch and kimodo to import."""
import ast
import io
import json
import sys
import tempfile
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import numpy as np

MOTION = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MOTION))


def train_function(name, namespace):
    path = MOTION / 'lora' / 'train.py'
    node = next(n for n in ast.parse(path.read_text(encoding='utf-8')).body if getattr(n, 'name', None) == name)
    exec(compile(ast.Module([node], []), str(path), 'exec'), namespace)
    return namespace[name]


class ServiceTest(unittest.TestCase):
    def test_prompts_come_from_the_given_vectors_and_an_unknown_prompt_fails(self):
        stubs = {n: mock.MagicMock() for n in ('torch', 'safetensors', 'safetensors.torch', 'transformers', 'kimodo',
                                               'kimodo.constraints', 'kimodo.model', 'kimodo.model.backbone')}
        stubs['kimodo'].__file__ = str(MOTION / 'kimodo' / '__init__.py')
        with mock.patch.dict(sys.modules, stubs):
            sys.modules.pop('backend_kimodo', None)
            import backend_kimodo
        self.addCleanup(sys.modules.pop, 'backend_kimodo', None)
        service = train_function('service', {'bk': backend_kimodo, 'DEV': 'cuda'})
        vector = np.zeros(4)
        with mock.patch.object(backend_kimodo.KimodoBackend, '_reference', lambda self: None):
            b = service(types.SimpleNamespace(skeleton='sk'), {'a person jumps up in place': vector})
        self.assertIs(b._encode('a person jumps up in place').base, vector)
        with self.assertRaises(KeyError):
            b._encode('a person sits down')


class SelfsampleTest(unittest.TestCase):
    def selfsample(self, bodies):
        out = Path(self.enterContext(tempfile.TemporaryDirectory()))
        prompts = out / 'prompts.json'
        prompts.write_text(json.dumps(bodies), encoding='utf-8')
        self.generated = generated = []

        class Backend:
            default_steps = 8

            def __init__(self, device):
                pass

            def generate(self, segments, **request):
                frames = sum(n for _, n in segments)
                generated.append(segments)
                return {'local_rot_mats': np.zeros((1, frames, 30, 3, 3)), 'root_positions': np.zeros((1, frames, 3))}, None, None

        def parse_generate(body, backend, steps):
            return {'segments': [(s['prompt'], round(s['seconds']*30)) for s in body.get('segments', [body])]}

        selfsample = train_function('selfsample', {
            'json': json, 'Path': Path, 'np': np, 'DEV': 'cuda', 'bk': types.SimpleNamespace(KimodoBackend=Backend),
            'sv': types.SimpleNamespace(parse_generate=parse_generate, FPS=30)})
        with redirect_stdout(io.StringIO()):
            selfsample(types.SimpleNamespace(prompts=str(prompts), out=str(out / 'set'), seeds=1))
        return [json.loads(line) for line in (out / 'set' / 'manifest.jsonl').read_text(encoding='utf-8').splitlines()]

    def test_a_body_of_one_prompt_is_a_clip_captioned_with_it(self):
        rows = self.selfsample([{'prompt': 'a person waves', 'seconds': 2}, {'segments': [{'prompt': 'a person sits', 'seconds': 3}]}])
        self.assertEqual([(r['caption'], r['frames'], r['seconds']) for r in rows], [('a person waves', 60, 2), ('a person sits', 90, 3)])

    def test_a_body_of_several_segments_is_refused_before_anything_is_generated(self):
        with self.assertRaises(SystemExit) as caught:
            self.selfsample([{'prompt': 'a person waves', 'seconds': 2},
                             {'segments': [{'prompt': 'a person sits', 'seconds': 3}, {'prompt': 'a person stands', 'seconds': 2}]}])
        self.assertIn('[1]', str(caught.exception))
        self.assertEqual(self.generated, [])


if __name__ == '__main__':
    unittest.main()
