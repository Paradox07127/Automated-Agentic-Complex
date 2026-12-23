"""keys_v2 reads codec 1 (LZFSE) EFKEY002 through the decoder library motion_import/native builds, named by AAC_LZFSE_LIB."""
import base64
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import numpy as np
CHARACTERS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(CHARACTERS))
from agentic_complex_build import keys_v2, native_library

NATIVE = CHARACTERS / 'agentic_complex_build/motion_import/native'
# keys_v2.encode(*clip(curves, frames), lzfse=True) through macOS libcompression: the small one is an LZVN block, the
# large one an LZFSE (bvx2) block.
VECTORS = {
    (2, 10): (
        'RUZLRVkwMDIBAAAACgAAAAAA8EGamZk+AgAAAFAAAACrqqo+q6qqPgAAAQABAAAACgAAAAAAAAABAAEBAQAAAAoAAAAoAAAAYnZ4blAA'
        'AABHAAAA6wAAAMAAAMi/AACQAARGMO2AvgAAQD4AACA/AACI80bARvhAHJhABEBAIKBGAEYQRoBGuOrwPwAA2L8AAKC/BgAAAAAAAABi'
        'dngk'),
    (8, 200): (
        'RUZLRVkwMDIBAAAAyAAAAAAA8EFERNRACAAAAAAZAACrqqo+q6qqPgAAAQABAAAAyAAAAAAAAAABAAEBAQAAAMgAAAAgAwAAAgABAgEA'
        'AADIAAAAQAYAAAMAAQMBAAAAyAAAAGAJAAAEAAEAAQAAAMgAAACADAAABQABAQEAAADIAAAAoA8AAAYAAQIBAAAAyAAAAMASAAAHAAED'
        'AQAAAMgAAADgFQAAYnZ4MgAZAADQABAFAB0AAPcM6N3wRgBgowAAAD9UoAEfATACCWwgJAF+gAAAAFc55RQAAF6AU4CLi9PTC74FuOA7'
        'AAAAAAAAAACAlw8AAAA4AQAAAE4AAACAEwAAgPUGfBB3AAAAwAkAAABwAgAAAJwAAAAAxwDACQBwAgCcAADHAMAJAHACAJwArDfglTgG'
        'AE4AgAUALADgDgBYAMACABYAAAD2duUZ0rlhocov9BzzIxiR4I7azovRrRBmnciZNG9EgRNs9imUNfgdzqPJ+9VWknSw4s7eIz6EXfZ9'
        '4LuVxjB/zh77sdip3Wto9+saiuPYAQAAAAAAAAAAAIDQiD9vJKKEH28gpoQXbyCmhBdvIKanccWLCOnhwxuIKeHFG4jVQRyoNMN4pdU0'
        'CGTy+SX+xZgP22RETnRidngk'),
}


def clip(curves, frames):
    """EFKEY001 keys of `curves` uniform rotation curves of `frames` keys at 30 fps, values from a fixed integer sequence, and
    their clip JSON."""
    rate = 30.0
    t = (np.arange(frames) / rate).astype(np.float32)
    keys, table = [], []
    for c in range(curves):
        k = np.zeros(frames, keys_v2.KEY)
        k['t'], k['v'] = t, ((np.arange(frames) * 7 + c * 13) % 64 - 32) / 16
        k['wi'] = k['wo'] = np.float32(1 / 3)
        slopes = keys_v2._slopes(k['t'], k['v'])
        k['i'][1:], k['o'][:-1] = slopes, slopes
        table.append(dict(node=c, attribute='rotation', component=c % 4, offset=8 + 28 * frames * c, count=frames, stride=28))
        keys.append(k.tobytes())
    return keys_v2.MAGIC1 + b''.join(keys), dict(frame_rate=rate, length=float(t[-1]), curves=table)


def build_library(directory):
    """The decoder library built into directory with the platform's build script."""
    if sys.platform == 'win32':
        library = directory / 'lzfse-decode.dll'
        command = ['cmd', '/d', '/c', 'call', str(NATIVE / 'build_lzfse.bat'), str(library)]
    else:
        library = directory / 'liblzfse-decode.dylib'
        command = ['bash', str(NATIVE / 'build_lzfse.sh'), str(library)]
    built = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding='utf-8', errors='replace')
    if built.returncode: raise AssertionError('building the LZFSE decoder failed: ' + built.stdout + built.stderr)
    return library


class Codec1Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Windows keeps a loaded DLL from being deleted.
        cls.scratch = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        cls.library = build_library(Path(cls.scratch.name))

    @classmethod
    def tearDownClass(cls):
        cls.scratch.cleanup()

    def setUp(self):
        # No libcompression, as on Windows.
        for context in (patch.object(keys_v2, '_LIB', None), patch.dict(os.environ, AAC_LZFSE_LIB=str(self.library))):
            context.start(); self.addCleanup(context.stop)

    def test_codec_1_decodes_to_the_efkey001_keys(self):
        for shape, text in VECTORS.items():
            packed = base64.b64decode(text)
            self.assertEqual(keys_v2.decode(packed), clip(*shape)[0], shape)

    def test_a_payload_longer_than_its_header_says_is_refused(self):
        packed = bytearray(base64.b64decode(VECTORS[8, 200]))
        fields = list(keys_v2.HEADER.unpack_from(packed))
        fields[6] -= 1
        keys_v2.HEADER.pack_into(packed, 0, *fields)
        with self.assertRaisesRegex(ValueError, 'payload size disagrees with the header'): keys_v2.decode(bytes(packed))


class DevLibraryTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(); self.addCleanup(scratch.cleanup)
        self.native = Path(scratch.name) / 'native'; self.native.mkdir()
        (self.native / 'lib.c').write_bytes(b'int x;')
        context = patch.object(native_library, 'BUILD', Path(scratch.name) / 'build'); context.start(); self.addCleanup(context.stop)

    def build(self, run):
        with patch.object(native_library.subprocess, 'run', run):
            return native_library.dev_library('lib', self.native, ('lib.c',), 'build', 'lib.bin')

    def test_two_threads_building_the_same_library_at_once_both_get_it(self):
        both = threading.Barrier(2, timeout=10)
        def run(command, **_):
            # Both builds write their output before either publishes it.
            both.wait(); Path(command[-1]).write_bytes(b'built'); both.wait()
            return subprocess.CompletedProcess(command, 0, '', '')
        results, errors = [], []
        def call():
            try: results.append(self.build(run))
            except Exception as error: errors.append(error)
        threads = [threading.Thread(target=call) for _ in range(2)]
        for thread in threads: thread.start()
        for thread in threads: thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(set(results)), 1)
        self.assertEqual(results[0].read_bytes(), b'built')
        self.assertEqual(sorted(p.name for p in results[0].parent.iterdir()), ['lib.bin'])

    def test_a_failed_build_leaves_nothing_behind(self):
        def run(command, **_):
            Path(command[-1]).write_bytes(b'half')
            return subprocess.CompletedProcess(command, 1, '', 'cc: error')
        with self.assertRaisesRegex(OSError, 'building lib.bin failed: cc: error'): self.build(run)
        self.assertEqual([p.name for p in (native_library.BUILD / 'lib').rglob('*') if p.is_file()], [])


if __name__ == '__main__':
    unittest.main()
