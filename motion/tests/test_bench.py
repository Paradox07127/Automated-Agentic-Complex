import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bench  # noqa: E402

NAMES = ['Hips'] + [f'j{i}' for i in range(1, 30)]


class FakeClient:
    """A service answering health with HEALTH and every generate with zeros."""
    HEALTH = {}

    def __init__(self, url, token):
        pass

    def wait_ready(self, seconds):
        return self.HEALTH

    def request(self, path):
        return {}, json.dumps({'names': NAMES}).encode()

    def generate(self, **body):
        frames = body['seconds']*30
        heading = np.zeros((1, frames, 2)); heading[..., 0] = 1
        motion = {'posed_joints': np.zeros((1, frames, 30, 3)), 'smooth_root_pos': np.zeros((1, frames, 3)), 'global_root_heading': heading}
        return motion, {'wall_ms': 1., 'generate_ms': 1., 'encode_ms': 1., 'seed': body['seed'], 'bytes': 0}


class MetaStepsTest(unittest.TestCase):
    def steps(self, health, *args):
        out = Path(self.enterContext(tempfile.TemporaryDirectory()))
        prompts = out / 'prompts.json'
        prompts.write_text(json.dumps({'classes': {'wave': ['a person waves']}}), encoding='utf-8')
        argv = ['bench.py', '--url', 'http://127.0.0.1:1', '--prompts', str(prompts), '--out', str(out / 'run'), *args]
        with mock.patch.object(sys, 'argv', argv), mock.patch.object(bench, 'Client', FakeClient), \
                mock.patch.object(FakeClient, 'HEALTH', health), mock.patch.dict(bench.os.environ, {'MOTION_SERVICE_TOKEN': 't'}), \
                redirect_stdout(io.StringIO()):
            bench.main()
        return json.loads((out / 'run' / 'text' / 'meta.json').read_text(encoding='utf-8'))['steps']

    def test_given_steps_are_recorded_when_health_lists_no_parameters(self):
        self.assertEqual(self.steps({'model': 'other'}, '--steps', '6'), 6)

    def test_without_steps_the_service_default_is_recorded(self):
        self.assertEqual(self.steps({'model': 'm', 'parameters': {'steps': {'default': 8}}}), 8)


if __name__ == '__main__':
    unittest.main()
