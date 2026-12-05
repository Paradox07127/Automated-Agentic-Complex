"""Synthetic fixtures only: no byte of a user mod or of game data."""
from pathlib import Path
import sys
import unittest

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS)]
from agentic_complex_build import efmi_geometry, import_outfit


class ImportOutfitTests(unittest.TestCase):
    def test_crc32c_equals_the_bytewise_reference(self):
        def reference(data, crc=0):
            crc ^= 0xFFFFFFFF
            for b in data:
                crc ^= b
                for _ in range(8):crc = (crc >> 1) ^ (0x82F63B78 if crc & 1 else 0)
            return crc ^ 0xFFFFFFFF
        rng = __import__('random').Random(7)
        lanes = import_outfit.CRC32C_LANES*import_outfit.CRC32C_LANE_MIN
        for n in (0, 1, 7, 8, lanes-1, lanes, lanes+1, lanes*3+5):
            data = rng.randbytes(n)
            for seed in (0, 0x12345678, 0xFFFFFFFF):
                with self.subTest(n=n, seed=seed):
                    self.assertEqual(import_outfit.crc32c(data, seed), reference(data, seed))
                    if n < lanes*3:self.assertEqual(efmi_geometry.crc32c(data, seed), reference(data, seed))


if __name__ == '__main__':
    unittest.main()
