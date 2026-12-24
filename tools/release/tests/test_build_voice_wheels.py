import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_voice_wheels


class BuildVoiceWheelsTests(unittest.TestCase):
    def test_a_sdist_that_differs_from_its_pin_is_never_run(self):
        with tempfile.TemporaryDirectory() as temporary:
            root, output = Path(temporary) / 'checkout', Path(temporary) / 'wheels'
            lock = root / 'app/packaging/voice-frontend-wheels.lock.json'; lock.parent.mkdir(parents=True)
            lock.write_text(json.dumps({'wheels': [{'name': 'pkg', 'version': '1.0', 'sdist': {
                'url': 'https://files.pythonhosted.org/x/pkg-1.0.tar.gz', 'sha256': '0' * 64}}]}), encoding='utf-8')
            with patch('build_voice_wheels.subprocess.run', side_effect=AssertionError('ran')), \
                    patch('harness_runtime.urllib.request.urlopen', side_effect=lambda *a, **k: io.BytesIO(b'tampered')), \
                    self.assertRaisesRegex(ValueError, 'download_hash_mismatch: .*pkg-1.0.tar.gz'):
                build_voice_wheels.build(output, root=root, platform='darwin-arm64')
            self.assertEqual(list(output.iterdir()), [])


if __name__ == '__main__': unittest.main()
