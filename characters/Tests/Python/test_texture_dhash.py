"""Synthetic fixtures only: no byte of a user mod or of game data."""
from pathlib import Path
import sys
import unittest

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS)]
from agentic_complex_build import texture_mips
from agentic_complex_build.texture_dhash import dhash

ALL = (1 << 64)-1


def texture(fmt, width, height, f):
    """One level of `fmt` whose pixel (x, y) is f(x, y), channel values 0..255; a block past the edge repeats the last pixel."""
    bw, _, _, encode, _, _ = texture_mips.CODECS[fmt]
    out = bytearray()
    for j in range(0, height, bw):
        for i in range(0, width, bw):
            out += encode([f(min(i+p % bw, width-1), min(j+p//bw, height-1)) for p in range(bw*bw)])
    return bytes(out)


class DhashTest(unittest.TestCase):
    def test_bc7_hashes_as_its_decoded_pixels(self):
        def f(x, y):return ((x*37+y*11) % 256, (x*13) % 256, (y*29) % 256, 255)
        for bc7_fmt, rgba_fmt in (('BC7_UNORM_BLOCK', 'R8G8B8A8_UNORM'), ('BC7_SRGB_BLOCK', 'R8G8B8A8_SRGB')):
            bc7 = texture(bc7_fmt, 36, 32, f)
            px = {}
            for j in range(8):
                for i in range(9):
                    values = texture_mips.bc7_decode(bc7[(j*9+i)*16:(j*9+i)*16+16])
                    for p in range(16):px[4*i+p % 4, 4*j+p//4] = values[4*p:4*p+4]
            rgba = b''.join(bytes(px[x, y]) for y in range(32) for x in range(36))
            h = dhash(rgba_fmt, [(36, 32, rgba)])
            self.assertNotIn(h, (0, ALL))
            self.assertEqual(dhash(bc7_fmt, [(36, 32, bc7)]), h)


if __name__ == '__main__':
    unittest.main()
