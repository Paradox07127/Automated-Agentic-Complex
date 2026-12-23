"""The pictures of a user's model: the formats read, their limits, and the BC7 textures made of them."""
import struct
import unittest
from unittest import mock

import numpy as np

import test_model_import as vrm_box
from agentic_complex_build import texture_mips
from agentic_complex_build.model_import import cutout, images, kit, parts
import vulkan_outfit

SHAPE = 100, 132


def painted(shape=SHAPE):
    """Soft shading with a hard-edged pattern and some grain, RGB from 0 to 255."""
    y, x = np.mgrid[:shape[0], :shape[1]]; soft = np.stack([120+90*np.sin(x/29), 130+80*np.cos(y/23), 100+(x+y)/4], -1)
    return (np.where(((x//17+y//13) % 3 == 0)[..., None], soft*.5+30, soft)+np.random.default_rng(5).normal(0, 2, (*shape, 1))).clip(0, 255)


def strands(shape=SHAPE):
    """Alpha of slanted strands with soft edges."""
    y, x = np.mgrid[:shape[0], :shape[1]]; return (128+300*np.sin(x/5+y/19)).clip(0, 255)


def levels(blob):
    """The uint8 RGBA levels of a BC7 blob, bottom row first as it holds them."""
    for m in blob.mips:
        w, h = m['width'], m['height']; across = (w+3)//4; raw = blob.data[m['offset']:m['offset']+m['size']]
        blocks = np.array([texture_mips.bc7_decode(raw[k:k+16]) for k in range(0, len(raw), 16)], np.uint8).reshape(-1, across, 4, 4, 4); yield blocks.transpose(0, 2, 1, 3, 4).reshape(-1, across*4, 4)[:h, :w]


def psnr(a, b):return 10*np.log10(255**2/((np.asarray(a, float)-b)**2).mean())


def tga(pixels, kind=2):
    h, w = pixels.shape[:2]; return struct.pack('<BBBHHBHHHHBB', 0, 0, kind, 0, 0, 0, 0, 0, w, h, 32, 8)+pixels[::-1, :, [2, 1, 0, 3]].tobytes()


def targa(kind, width, height, bits, descriptor, body, palette=b'', first=0, palette_bits=24):
    """A TGA of a given header and the bytes after it; a palette makes it colour-mapped."""
    return struct.pack('<BBBHHBHHHHBB', 0, 1 if palette else 0, kind, first, len(palette)*8//palette_bits, palette_bits if palette else 0, 0, 0, width, height, bits, descriptor)+palette+body


def bitmap(header, body, gap=b''):
    """A BMP of a DIB header, then gap (a palette, or bytes before the pixels), then body."""
    start = 14+len(header)+len(gap); return b'BM'+struct.pack('<IHHI', start+len(body), 0, 0, start)+header+gap+body


def info(width, height, bits, compression=0):return struct.pack('<IiiHHIIiiII', 40, width, height, 1, bits, compression, 0, 2835, 2835, 0, 0)


RED, BLUE = b'\0\0\xff', b'\xff\0\0'


def light(pixels):return 255*parts.linear(np.asarray(pixels, float)/255)


class ModelImages(unittest.TestCase):
    def test_a_compressed_texture_looks_like_its_picture_at_every_size(self):
        a = painted()
        for color in (True, False):
            blob = kit.texture(a, color); self.assertEqual(blob.rd_format_name, 'BC7_SRGB_BLOCK' if color else 'BC7_UNORM_BLOCK')
            vulkan_outfit.texture_rows(dict(width=blob.width, height=blob.height, mip_count=len(blob.mips), rd_format_name=blob.rd_format_name), blob.data); want = a[::-1]
            for level in levels(blob):self.assertEqual(level.shape[:2], want.shape[:2]); self.assertGreater(psnr(level[..., :3], want), 40 if want.shape == a.shape else 30); want = 255*parts.srgb(images.halved(light(want))/255) if color else images.halved(want)
            self.assertEqual(level.shape, (1, 1, 4))

    def test_a_compressed_mask_keeps_its_holes(self):
        a = strands(); blob = kit.texture(np.repeat(a[..., None], 4, -1), False, 0); first, *rest = levels(blob); kept = np.rint(a[::-1]) >= cutout.HALF
        self.assertEqual(blob.rd_format_name, 'BC7_UNORM_BLOCK'); self.assertLessEqual(((first[..., 0] >= cutout.HALF) != kept).mean(), .005)
        for level in rest[:3]:self.assertAlmostEqual((level[..., 0] >= cutout.HALF).mean(), kept.mean(), delta=.03)

    def assertPixels(self, data, want):np.testing.assert_array_equal(images.decode(data, 'x'), np.uint8(want))

    def assertRefused(self, data):
        with self.assertRaisesRegex(ValueError, '^unsupported_model:image:x$'):images.decode(data, 'x')

    def test_a_tga_is_read_in_every_layout_it_states(self):
        self.assertPixels(targa(2, 2, 1, 24, 0x30, BLUE+RED), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        self.assertPixels(targa(1, 2, 1, 8, 0x20, b'\0\1', RED+BLUE), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        self.assertPixels(targa(10, 3, 1, 24, 0x20, b'\x81'+RED+b'\0'+BLUE), [[[255, 0, 0, 255]]*2+[[0, 0, 255, 255]]])
        # A 32-bit TGA that declares no alpha bits and leaves the fourth byte 0 is opaque; one with alpha in that byte keeps it.
        self.assertPixels(targa(2, 2, 1, 32, 0x20, RED+b'\0'+BLUE+b'\0'), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        self.assertPixels(targa(2, 2, 1, 32, 0x20, RED+b'\x80'+BLUE+b'\0'), [[[255, 0, 0, 128], [0, 0, 255, 0]]])

    def test_a_tga_that_ends_early_or_says_more_than_it_holds_is_refused(self):
        for data in (targa(2, 2, 1, 24, 0x20, RED+BLUE)[:17], targa(10, 2, 1, 24, 0x20, b'\x01'+RED), targa(10, 2, 1, 24, 0x20, b'\x82'+RED),
                     targa(1, 2, 1, 8, 0x20, b'\1\2', RED+BLUE, first=1), targa(1, 2, 1, 8, 0x20, b'\0', RED+BLUE), targa(9, 2, 1, 8, 0x20, b'\x81\0', RED+BLUE)[:-3],
                     targa(1, 2, 1, 8, 0x20, b'\0\2', RED+BLUE), targa(9, 2, 1, 8, 0x20, b'\x81\2', RED+BLUE)):
            self.assertRefused(data)

    def test_a_bmp_is_read_in_every_layout_it_states(self):
        self.assertPixels(bitmap(info(2, 1, 24), RED+BLUE+b'\0\0', b'\0\0'), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        self.assertPixels(bitmap(struct.pack('<IHHHH', 12, 2, 1, 1, 1), b'\x40\0\0\0', RED+BLUE), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        v3 = struct.pack('<IiiHHIIiiII', 56, 1, 1, 1, 32, 3, 4, 2835, 2835, 0, 0)+struct.pack('<IIII', 0xff0000, 0xff00, 0xff, 0xff000000)
        self.assertPixels(bitmap(v3, b'\0\0\xff\x80'), [[[255, 0, 0, 128]]])
        self.assertPixels(bitmap(info(2, 1, 8), b'\1\0\0\0', RED+b'\0'+BLUE+b'\0'), [[[0, 0, 255, 255], [255, 0, 0, 255]]])
        # A 32-bit BI_RGB BMP keeps its fourth byte as alpha, and reads opaque when that byte is 0 throughout.
        self.assertPixels(bitmap(info(1, 1, 32), RED+b'\x80'), [[[255, 0, 0, 128]]]); self.assertPixels(bitmap(info(1, 1, 32), RED+b'\0'), [[[255, 0, 0, 255]]])
        # Only the padding of the last row missing loses no pixel.
        self.assertPixels(bitmap(info(2, 1, 24), RED+BLUE+b'\0\0')[:-2], [[[255, 0, 0, 255], [0, 0, 255, 255]]])

    def test_a_bmp_that_ends_early_or_points_past_its_palette_is_refused(self):
        for data in (bitmap(info(2, 1, 24), RED+BLUE+b'\0\0')[:-5], bitmap(info(2, 2, 24), (RED+BLUE+b'\0\0')*2)[:-8], bitmap(info(2, 1, 8), b'\1\5\0\0', RED+b'\0'+BLUE+b'\0'),
                     bitmap(info(2, 1, 7), b'\1\0\0\0', RED+b'\0'+BLUE+b'\0')):
            self.assertRefused(data)

    def test_pictures_over_the_limits_are_refused_before_anything_is_allocated(self):
        wide = bytearray(vrm_box.png((1, 2, 3))); wide[16:20] = struct.pack('>I', 16385); huge = tga(np.zeros((1, 1, 4), np.uint8), 10); huge = huge[:12]+b'\xff\xff\xff\xff'+huge[16:]; small = tga(np.zeros((4, 4, 4), np.uint8))
        with mock.patch.object(images, 'HELD', []), mock.patch.object(images, 'MAX_PIXELS', 32):
            held = [images.decode(small, str(k)) for k in range(2)]
            with mock.patch.object(images.np, 'empty', side_effect=AssertionError):
                for data, code in ((bytes(wide), 'image:x'), (huge, 'image:x'), (small, 'images_too_large:x')):
                    with self.assertRaisesRegex(ValueError, '^unsupported_model:'+code):images.decode(data, 'x')
            # A picture no longer in use makes room.
            del held[0]; images.decode(small, 'x')


if __name__ == '__main__':
    unittest.main()
