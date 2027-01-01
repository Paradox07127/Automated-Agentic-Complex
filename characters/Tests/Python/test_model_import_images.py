"""The pictures of a user's model: the formats read, their limits, and the BC7 textures made of them."""
import struct
import unittest
from unittest import mock
import zlib

import numpy as np

import test_model_import as vrm_box
from agentic_complex_build import texture_mips
from agentic_complex_build.model_import import cutout, images, kit, parts
import vulkan_frame

SHAPE = 100, 132


def painted(shape=SHAPE):
    """Soft shading with a hard-edged pattern and some grain, RGB from 0 to 255."""
    y, x = np.mgrid[:shape[0], :shape[1]]; soft = np.stack([120+90*np.sin(x/29), 130+80*np.cos(y/23), 100+(x+y)/4], -1)
    return (np.where(((x//17+y//13) % 3 == 0)[..., None], soft*.5+30, soft)+np.random.default_rng(5).normal(0, 2, (*shape, 1))).clip(0, 255)


def strands(shape=SHAPE):
    """Alpha of slanted strands with soft edges."""
    y, x = np.mgrid[:shape[0], :shape[1]]; return (128+300*np.sin(x/5+y/19)).clip(0, 255)


def levels(blob):
    """The RGBA levels of a texture from 0 to 255, bottom row first as it holds them."""
    fmt = blob.rd_format_name
    for m in blob.mips:yield np.rint(texture_mips.values(fmt, texture_mips.decode_level(fmt, blob.data[m['offset']:m['offset']+m['size']], m['width'], m['height'])))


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


# One block of each BC7 mode and the CRC-32 of its 64 RGBA bytes.
BC7_BLOCKS = (('8b4ae5f1a94106a0956a26afbccdafe5', 0xdcc47786), ('62f90a945f5693c642276ad5ab2da739', 0x1760bc96), ('4451370e99b2d74c3427fa48d732a1df', 0x8e9ed785),
              ('78aca1e926115901dd06f27f8f063cd2', 0xe98f5538), ('5019a621f9bd0ccc21397c1ec795ca77', 0xc542bc6e), ('60dc03d17a88934d85527357a2e64647', 0x764c1884),
              ('c03e2fb81f223f4192c58efd5185f071', 0xa0bc8648), ('80f7677a1f132a818d882195a100b28d', 0x7e519229))


class ModelImages(unittest.TestCase):
    def test_a_bc7_block_of_every_mode_has_its_pixels(self):
        found = images.bc7_pixels(np.frombuffer(bytes.fromhex(''.join(b for b, _ in BC7_BLOCKS)), np.uint8).reshape(-1, 16))
        self.assertEqual([zlib.crc32(px.tobytes()) for px in found], [crc for _, crc in BC7_BLOCKS])

    def test_a_mods_texture_of_one_level_gets_the_rest_in_its_own_format(self):
        a = np.dstack([painted(), strands()])/255
        for fmt, (_, _, _, _, color, normal) in texture_mips.CODECS.items():
            if normal:continue
            first = texture_mips.encode_level(fmt, np.concatenate([parts.linear(a[..., :3]), a[..., 3:]], -1) if color else a)
            one = texture_mips.TextureBlob(first, SHAPE[1], SHAPE[0], fmt, texture_mips.chain(fmt, SHAPE[1], SHAPE[0], 1)); blob = texture_mips.filled(one, 8)
            self.assertEqual((blob.data[:len(first)], len(blob.mips), blob.mips[-1]['width']), (first, 8, 1)); want, *rest = levels(blob)
            for level in rest[:3]:
                want = np.concatenate([255*parts.srgb(images.halved(light(want[..., :3]))/255), images.halved(want[..., 3:])], -1) if color else images.halved(want)
                self.assertEqual(level.shape, want.shape); self.assertGreater(psnr(level, want), 24, fmt)

    def test_a_normal_maps_levels_hold_unit_vectors(self):
        # Two slopes that lean apart average to a flat surface's vector, not to a shorter one.
        level = np.empty((16, 16, 2)); level[..., 0] = (1+np.where(np.arange(16)//4 % 2, .6, -.6))/2; level[..., 1] = (1+.48)/2
        for _ in range(3):level = texture_mips.halved('BC5_UNORM_BLOCK', level)
        np.testing.assert_allclose(2*level-1, np.broadcast_to([0, .6], level.shape), atol=1e-6)

    def test_a_compressed_texture_looks_like_its_picture_at_every_size(self):
        a = painted()
        for color in (True, False):
            blob = kit.texture(a, color); self.assertEqual(blob.rd_format_name, 'BC7_SRGB_BLOCK' if color else 'BC7_UNORM_BLOCK')
            vulkan_frame.texture_layout(dict(width=blob.width, height=blob.height, mip_count=len(blob.mips), rd_format_name=blob.rd_format_name), blob.data); want = a[::-1]
            for level in levels(blob):self.assertEqual(level.shape[:2], want.shape[:2]); self.assertGreater(psnr(level[..., :3], want), 40 if want.shape == a.shape else 30); want = 255*parts.srgb(images.halved(light(want))/255) if color else images.halved(want)
            self.assertEqual(level.shape, (1, 1, 4))

    def test_a_compressed_mask_keeps_its_holes(self):
        a = strands(); blob = kit.texture(np.repeat(a[..., None], 4, -1), False, 0); first, *rest = levels(blob); kept = np.rint(a[::-1]) >= cutout.HALF
        self.assertEqual(blob.rd_format_name, 'BC7_UNORM_BLOCK'); self.assertLessEqual(((first[..., 0] >= cutout.HALF) != kept).mean(), .005)
        for level in rest[:3]:self.assertAlmostEqual((level[..., 0] >= cutout.HALF).mean(), kept.mean(), delta=.03)

    def assertPixels(self, data, want):np.testing.assert_array_equal(images.decode(data, 'x'), np.uint8(want))

    def test_a_tga_is_read_in_every_layout_it_states(self):
        self.assertPixels(targa(2, 2, 1, 24, 0x30, BLUE+RED), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        self.assertPixels(targa(1, 2, 1, 8, 0x20, b'\0\1', RED+BLUE), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        # A palette that holds the colours from index 1 on.
        self.assertPixels(targa(1, 2, 1, 8, 0x20, b'\1\2', RED+BLUE, first=1), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        self.assertPixels(targa(10, 3, 1, 24, 0x20, b'\x81'+RED+b'\0'+BLUE), [[[255, 0, 0, 255]]*2+[[0, 0, 255, 255]]])
        # A 32-bit TGA that declares no alpha bits and leaves the fourth byte 0 is opaque; one with alpha in that byte keeps it.
        self.assertPixels(targa(2, 2, 1, 32, 0x20, RED+b'\0'+BLUE+b'\0'), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        self.assertPixels(targa(2, 2, 1, 32, 0x20, RED+b'\x80'+BLUE+b'\0'), [[[255, 0, 0, 128], [0, 0, 255, 0]]])

    def test_a_picture_that_ends_early_is_black_where_it_ends(self):
        self.assertPixels(targa(10, 2, 2, 24, 0x20, b'\x81'+RED), [[[255, 0, 0, 255]]*2, [[0, 0, 0, 255]]*2])
        self.assertPixels(bitmap(info(2, 2, 24), (RED+BLUE+b'\0\0')*2)[:-8], [[[0, 0, 0, 255]]*2, [[255, 0, 0, 255], [0, 0, 255, 255]]])

    def test_a_png_of_apple_s_own_variant_is_refused(self):
        # Its pixels are deflated without zlib's 2 bytes before them and 4 after.
        chunks = (b'CgBI', bytes(4)), (b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 6, 0, 0, 0)), (b'IDAT', zlib.compress(b'\0'+BLUE+b'\xff')[2:-4]), (b'IEND', b'')
        apple = b'\x89PNG\r\n\x1a\n'+b''.join(struct.pack('>I', len(d))+t+d+struct.pack('>I', zlib.crc32(t+d)) for t, d in chunks)
        with self.assertRaisesRegex(ValueError, '^unsupported_model:image:x$'):images.decode(apple, 'x')

    def test_a_bmp_is_read_in_every_layout_it_states(self):
        self.assertPixels(bitmap(info(2, 1, 24), RED+BLUE+b'\0\0', b'\0\0'), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        self.assertPixels(bitmap(struct.pack('<IHHHH', 12, 2, 1, 1, 1), b'\x40\0\0\0', RED+BLUE), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        v3 = struct.pack('<IiiHHIIiiII', 56, 1, 1, 1, 32, 3, 4, 2835, 2835, 0, 0)+struct.pack('<IIII', 0xff0000, 0xff00, 0xff, 0xff000000)
        self.assertPixels(bitmap(v3, b'\0\0\xff\x80'), [[[255, 0, 0, 128]]])
        self.assertPixels(bitmap(info(2, 1, 8), b'\1\0\0\0', RED+b'\0'+BLUE+b'\0'), [[[0, 0, 255, 255], [255, 0, 0, 255]]])
        # A full palette with a gap between it and the pixels.
        self.assertPixels(bitmap(info(2, 1, 8), b'\0\xff\0\0', (RED+b'\0')*255+BLUE+bytes(5)), [[[255, 0, 0, 255], [0, 0, 255, 255]]])
        # A 32-bit BI_RGB BMP keeps its fourth byte as alpha, and reads opaque when that byte is 0 throughout.
        self.assertPixels(bitmap(info(1, 1, 32), RED+b'\x80'), [[[255, 0, 0, 128]]]); self.assertPixels(bitmap(info(1, 1, 32), RED+b'\0'), [[[255, 0, 0, 255]]])
        # Only the padding of the last row missing loses no pixel.
        self.assertPixels(bitmap(info(2, 1, 24), RED+BLUE+b'\0\0')[:-2], [[[255, 0, 0, 255], [0, 0, 255, 255]]])

    def test_a_jpeg_with_half_as_many_colour_columns_keeps_the_colour_of_its_right_edge(self):
        def part(marker, body):return b'\xff'+bytes((marker,))+struct.pack('>H', len(body)+2)+body
        # 18x1, two luma columns for each column of colour: grey, then from column 16 on a Cb 40 higher.
        jpeg = (b'\xff\xd8'+part(0xdb, b'\0'+b'\x08'*64)+part(0xc0, struct.pack('>BHHB', 8, 1, 18, 3)+b'\1\x21\0\2\x11\0\3\x11\0')
                +part(0xc4, b'\0\1\1'+bytes(14)+b'\0\6'+b'\x10\1'+bytes(15)+b'\0')+part(0xda, b'\3\1\0\2\0\3\0\0\x3f\0')+b'\0\x0a\x81\xff\xd9')
        # Each column lies a quarter of the way from the nearest sample of colour to the next, and the last one is that sample.
        np.testing.assert_allclose(images.decode(jpeg, 'x')[0, 13:, 2], 128+1.772*np.array([0, 0, 10, 30, 40]), atol=1)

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
