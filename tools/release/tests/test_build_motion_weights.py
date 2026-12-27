"""build_motion_weights.py's entries against what agentd takes and motion/server.py reads."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT / 'tools/release'), str(ROOT / 'motion')]
import build_motion_weights as build  # noqa: E402
import component_index  # noqa: E402
from server import HYMOTION_FILES  # noqa: E402


class BuildMotionWeightsTest(unittest.TestCase):
    def test_the_app_can_install_each_model_on_both_systems_and_the_service_finds_its_files(self):
        def read(url):
            if '/api/models/' not in url:
                return b'small'
            return json.dumps({'siblings': [{'rfilename': name, 'size': 7, 'lfs': {'sha256': 'a' * 64}} for name in
                                            ('HY-Motion-1.0/latest.ckpt', 'HY-Motion-1.0-Lite/latest.ckpt', 'clip_l.safetensors')]}).encode()
        with tempfile.TemporaryDirectory() as out, patch.object(build, 'read', read), \
             patch.object(sys, 'argv', ['build', '--version', '1.0', '--out', out]), patch('builtins.print'):
            build.main()
            for id in build.MODELS:
                for platform in build.PLATFORMS:
                    with self.subTest(id=id, platform=platform):
                        entry = json.loads((Path(out) / f'{id}-{platform}.json').read_text(encoding='utf-8'))
                        self.assertIsNotNone(component_index.agentd_index.read_entry({**entry, 'url': 'https://example.com/a.tar.gz'}))
                        self.assertLessEqual(entry['requires'].items(), component_index.agentd_index.provided().items())
                        self.assertLessEqual(set(HYMOTION_FILES), {file['name'] for file in entry['files']})


if __name__ == '__main__':
    unittest.main()
