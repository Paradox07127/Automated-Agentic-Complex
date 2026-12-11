"""gsv_server exits with its own error code, not an abort, when the default voice fails to load partway: with the DiT file
missing it loads every model before the DiT, frees them, and returns 1; ggml-metal aborts at exit while any buffer of the
freed models is still allocated.

gsv_server is what voice/gsv/build_mac.sh builds from the current lock.json (tools/release/build_components.py's cache,
built on first use). The models come from GSV_BASE_DIR, else from the installed app's voice base for agentd's base
manifest, cloned (cp -c) into a temporary directory without the DiT file. macOS only; skipped without the files.
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[3]
MANIFEST = json.loads((REPO / 'agent/agentd/voice/gsv_base_manifest.json').read_text(encoding='utf-8'))
MISSING = 'gsv-dit-f16all.gguf'
# What gsv_engine::load opens before the DiT.
LOADED = ('gsv-refcode.gguf', 'gsv-cond-f16.gguf', 'resampy_kaiser_best.bin', 'gsv-bert-f16.gguf', 'gsv-ar-q8.gguf')


def base_dir():
    if os.environ.get('GSV_BASE_DIR'):
        return Path(os.environ['GSV_BASE_DIR'])
    state = json.loads((REPO / 'protocol/ids.json').read_text(encoding='utf-8'))['dirs']['agentd_state']
    return (Path.home() / state).parent / 'voice-base' / MANIFEST['version']


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


@unittest.skipUnless(sys.platform == 'darwin', 'gsv_server is built by build_mac.sh on macOS only')
class FailedLoadExitTest(unittest.TestCase):
    def test_missing_dit_exits_1(self):
        base = base_dir()
        if not all((base / name).is_file() for name in LOADED):
            self.skipTest(f'no base model files in {base}')
        sys.path.insert(0, str(REPO / 'tools/release'))
        import build_components
        server = build_components.gsv_server_macos()
        with tempfile.TemporaryDirectory() as tmp:
            models = Path(tmp) / 'models'
            models.mkdir()
            subprocess.run(['cp', '-c', *(str(base / name) for name in LOADED), str(models)], check=True)
            done = subprocess.run([str(server), '--models', str(models), '--device', 'gpu:0', '--host', '127.0.0.1',
                                   '--port', str(free_port()), '--log-dir', str(Path(tmp) / 'logs')],
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=120, cwd=tmp)
        err = done.stderr.decode('utf-8', 'replace')
        self.assertEqual(done.returncode, 1, err[-3000:])
        self.assertIn('engine load failed for voice: default', err)
        self.assertIn(MISSING, err)


if __name__ == '__main__':
    unittest.main()
