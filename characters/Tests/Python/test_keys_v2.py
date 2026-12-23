"""keys_v2 reads codec 1 (LZFSE) EFKEY002 through native_library's decoder."""
import base64
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np
CHARACTERS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(CHARACTERS))
from agentic_complex_build import keys_v2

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


class Codec1Tests(unittest.TestCase):
    def setUp(self):
        # No libcompression, as on Windows.
        context = patch.object(keys_v2, '_LIB', None); context.start(); self.addCleanup(context.stop)

    def test_codec_1_decodes_to_the_efkey001_keys(self):
        for shape, text in VECTORS.items():
            packed = base64.b64decode(text)
            self.assertEqual(keys_v2.decode(packed), clip(*shape)[0], shape)


if __name__ == '__main__':
    unittest.main()
