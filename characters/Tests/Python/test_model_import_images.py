"""The pictures of a user's model: the formats read, their limits, and the BC7 textures made of them."""
import os
from pathlib import Path
import struct
import tempfile
import unittest
from unittest import mock
import zlib

import numpy as np

import test_model_import as vrm_box
from agentic_complex_build import native_library, texture_mips
from agentic_complex_build.model_import import cutout, formats, images, kit, parts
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


def bmp(pixels, down=False):
    h, w = pixels.shape[:2]; rows = b''.join(r[:, ::-1].tobytes()+bytes(-3*w % 4) for r in pixels[::1 if down else -1, :, :3])
    return b'BM'+struct.pack('<IHHI', 54+len(rows), 0, 0, 54)+struct.pack('<IiiHHIIiiII', 40, w, -h if down else h, 1, 24, 0, len(rows), 0, 0, 0, 0)+rows


def targa(kind, width, height, bits, descriptor, body, palette=b'', first=0, palette_bits=24):
    """A TGA of a given header and the bytes after it; a palette makes it colour-mapped."""
    return struct.pack('<BBBHHBHHHHBB', 0, 1 if palette else 0, kind, first, len(palette)*8//palette_bits, palette_bits if palette else 0, 0, 0, width, height, bits, descriptor)+palette+body


def bitmap(header, body, gap=b''):
    """A BMP of a DIB header, then gap (a palette, or bytes before the pixels), then body."""
    start = 14+len(header)+len(gap); return b'BM'+struct.pack('<IHHI', start+len(body), 0, 0, start)+header+gap+body


def info(width, height, bits, compression=0):return struct.pack('<IiiHHIIiiII', 40, width, height, 1, bits, compression, 0, 2835, 2835, 0, 0)


def chunk(kind, data):return struct.pack('>I', len(data))+kind+data+struct.pack('>I', zlib.crc32(kind+data))


def png(width, height, depth, color, raw, first=b'', squeeze=zlib.compress):
    return b'\x89PNG\r\n\x1a\n'+first+chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, depth, color, 0, 0, 0))+chunk(b'IDAT', squeeze(raw))+chunk(b'IEND', b'')


def segment(marker, body):return bytes([255, marker])+struct.pack('>H', len(body)+2)+body


def frame(width, height, components=1, marker=0xc0):return segment(marker, struct.pack('>BHHB', 8, height, width, components)+b''.join(bytes([k+1, 0x11, 0]) for k in range(components)))


def jpeg(width, height, scans, components=1, restart=0, end=b'\xff\xd9'):
    """A baseline JPEG with one table of each kind, under which the bits 00 are a flat grey block: then each scan as (its components, its entropy bytes)."""
    out = b'\xff\xd8'+segment(0xdb, bytes(1)+bytes([1])*64)+segment(0xc4, b'\x00\x01'+bytes(16)+b'\x10\x01'+bytes(16))
    out += frame(width, height, components)+(segment(0xdd, struct.pack('>H', restart)) if restart else b'')
    for picked, data in scans:out += segment(0xda, bytes([len(picked)])+b''.join(bytes([k, 0]) for k in picked)+b'\x00\x3f\x00')+data
    return out+end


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

    def test_a_smaller_level_takes_every_texel_in_and_a_colours_as_light(self):
        self.assertEqual(images.halved(np.uint8([[[0], [0], [255]]])).item(), 85); self.assertEqual(images.halved(np.full((3, 5, 1), 255, np.uint8)).tolist(), [[[255], [255]]])
        checks = np.array([[0, 255], [255, 0]])[..., None]*np.ones(4)
        for color, shown in ((True, 188), (False, 128)):self.assertEqual(list(kit.texture(checks, color).data[-4:]), [shown]*3+[128])

    def test_encoding_gives_the_same_bytes_every_time_and_on_any_number_of_threads(self):
        a = np.concatenate([painted((300, 90)), strands((300, 90))[..., None]], -1).astype(np.uint8); one = images.compressed([a], 1)
        for threads in (1, 3, 16):self.assertEqual(images.compressed([a], threads), one)

    def test_a_compressed_mask_keeps_its_holes(self):
        a = strands(); blob = kit.texture(np.repeat(a[..., None], 4, -1), False, 0); first, *rest = levels(blob); kept = np.rint(a[::-1]) >= cutout.HALF
        self.assertEqual(blob.rd_format_name, 'BC7_UNORM_BLOCK'); self.assertLessEqual(((first[..., 0] >= cutout.HALF) != kept).mean(), .005)
        for level in rest[:3]:self.assertAlmostEqual((level[..., 0] >= cutout.HALF).mean(), kept.mean(), delta=.03)

    def test_cloth_that_cuts_itself_stays_plain_pixels(self):
        """cutout.write moves its alpha byte by byte to the base's own threshold."""
        blob = kit.texture(np.concatenate([painted(), strands()[..., None]], -1), True, 3); self.assertEqual((blob.rd_format_name, blob.mips[0]['size']), ('R8G8B8A8_SRGB', SHAPE[0]*SHAPE[1]*4))

    def test_one_picture_is_encoded_once(self):
        with mock.patch.object(images, 'compressed', wraps=images.compressed) as encode:
            a = painted((80, 80)); first = kit.texture(a, True); self.assertIs(kit.texture(a.copy(), True), first); self.assertEqual(encode.call_count, 1)
            self.assertIsNot(kit.texture(a, False), first); self.assertEqual(encode.call_count, 2)

    def test_tga_and_bmp(self):
        a = np.random.default_rng(1).integers(0, 256, (5, 7, 4), np.uint8); np.testing.assert_array_equal(images.decode(tga(a), 'a.tga'), a); a[..., 3] = 255
        for down in (False, True):np.testing.assert_array_equal(images.decode(bmp(a, down), 'a.bmp'), a)
        with self.assertRaisesRegex(ValueError, 'unsupported_model:image:a.tga'):images.decode(tga(a)[:-1], 'a.tga')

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

    def test_a_png_that_is_no_plain_png_or_holds_far_more_than_its_pixels_is_refused(self):
        self.assertPixels(png(1, 1, 8, 0, b'\0\x80'), [[[128, 128, 128, 255]]])
        raw = lambda data:(lambda squeeze:squeeze.compress(data)+squeeze.flush())(zlib.compressobj(wbits=-15))
        for data in (png(1, 1, 2, 2, b'\0\xff'), png(1, 1, 8, 0, b'\0\x80'+bytes(64 << 20)), png(1, 1, 8, 6, b'\0\0\0\xff\xff', chunk(b'CgBI', b'\x50\0\x20\6'), raw)):
            self.assertRefused(data)

    def test_a_jpeg_is_read_when_all_of_it_is_there(self):
        grey = lambda w:[[[128, 128, 128, 255]]*w]*8
        self.assertPixels(jpeg(8, 8, [((1,), b'\x3f')]), grey(8)); self.assertPixels(jpeg(8, 8, [((1, 2, 3), b'\x03')], 3), grey(8))
        self.assertPixels(jpeg(8, 8, [((k,), b'\x3f') for k in (1, 2, 3)], 3), grey(8)); self.assertPixels(jpeg(16, 8, [((1,), b'\x3f\xff\xd0\x3f')], restart=1), grey(16))
        self.assertPixels(jpeg(8, 8, [((1,), b'\x3f')]*3), grey(8))

    def test_a_progressive_jpeg_keeps_the_last_block_of_a_scan(self):
        """Its AC scan gives both blocks one horizontal wave; the bits of the last block are read ahead with the end marker after them."""
        tables = segment(0xdb, bytes(1)+bytes([1])*64)+segment(0xc4, b'\x00\x01'+bytes(16))+segment(0xc4, b'\x10\x01\x01'+bytes(14)+b'\x00\x07')
        scan = lambda start, end, data:segment(0xda, bytes([1, 1, 0, start, end, 0]))+data
        data = b'\xff\xd8'+tables+frame(16, 8, marker=0xc2)+scan(0, 0, b'\x3f')+scan(1, 63, b'\xbf\xaf\xef')+b'\xff\xd9'; out = images.decode(data, 'x')
        np.testing.assert_array_equal(out[:, :8], out[:, 8:]); self.assertGreater(np.ptp(out[..., 0]), 20); np.testing.assert_array_equal(images.decode(data, 'x'), out)

    def test_a_jpeg_with_a_part_missing_is_refused(self):
        bad_table = b'\xff\xd8'+frame(8, 8)+segment(0xdb, b'\5'+bytes(64))+b'\xff\xd9'
        for data in (bad_table, jpeg(8, 8, []), jpeg(8, 8, [((1,), b'\x3f')], 3), jpeg(16, 8, [((1,), b'\x3f')], restart=1), jpeg(8, 8, [((1,), b'\x3f')], end=b''),
                     jpeg(16, 8, [((1,), b'')], end=b''), jpeg(8, 8, [((1,), b'\x3f')], 3).replace(b'\2\x11\0\3\x11\0', b'\1\x11\0\1\x11\0'), jpeg(8, 8, [((1,), b'\x3f')]*65)):
            self.assertRefused(data)

    def test_a_model_read_after_another_has_the_whole_allowance(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(images, 'HELD', []), mock.patch.object(images, 'MAX_PIXELS', 8):
            earlier = images.decode(vrm_box.png((1, 2, 3)), 'x'); formats.read(vrm_box.write_vrm(Path(folder)/'box.vrm')); self.assertEqual(earlier.shape, (2, 2, 4))

    def test_formats_it_cannot_read_are_named(self):
        for head in (b'DDS '+bytes(124), b'RIFF\x24\0\0\0WEBPVP8 '+bytes(24)):
            with self.assertRaisesRegex(ValueError, '^unsupported_model:image_format:cape$'):images.decode(head, 'cape')

    def test_a_large_picture_is_averaged_down(self):
        a = np.random.default_rng(2).integers(0, 256, (18, 33, 4), np.uint8)
        with mock.patch.object(images, 'MAX_SIDE', 8):out = images.decode(tga(a), 'a')
        self.assertEqual(out.shape, (4, 8, 4)); np.testing.assert_allclose(out, a[:16, :32].reshape(4, 4, 8, 4, 4).mean((1, 3)), atol=.51)

    def test_pictures_over_the_limits_are_refused_before_anything_is_allocated(self):
        wide = bytearray(vrm_box.png((1, 2, 3))); wide[16:20] = struct.pack('>I', 16385); huge = tga(np.zeros((1, 1, 4), np.uint8), 10); huge = huge[:12]+b'\xff\xff\xff\xff'+huge[16:]; small = tga(np.zeros((4, 4, 4), np.uint8))
        with mock.patch.object(images, 'HELD', []), mock.patch.object(images, 'MAX_PIXELS', 32):
            held = [images.decode(small, str(k)) for k in range(2)]
            with mock.patch.object(images.np, 'empty', side_effect=AssertionError):
                for data, code in ((bytes(wide), 'image:x'), (huge, 'image:x'), (small, 'images_too_large:x')):
                    with self.assertRaisesRegex(ValueError, '^unsupported_model:'+code):images.decode(data, 'x')
            # A picture no longer in use makes room.
            del held[0]; images.decode(small, 'x')

    def test_the_app_names_its_own_library(self):
        path = str(native_library.dev_library('image-decode', images.NATIVE, images.SOURCES, 'build', images.LIBRARY)); self.addCleanup(images.library.cache_clear); images.library.cache_clear()
        with mock.patch.dict(os.environ, AAC_IMAGE_LIB=path), mock.patch.object(native_library, 'dev_library', side_effect=AssertionError):self.assertEqual(images.decode(vrm_box.png((1, 2, 3)), 'x').shape, (2, 2, 4))


if __name__ == '__main__':
    unittest.main()
