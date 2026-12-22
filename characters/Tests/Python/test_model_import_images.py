"""The pictures of a user's model: the formats read, their limits, and the BC7 textures made of them."""
import os
import struct
import unittest
from unittest import mock

import numpy as np

import test_model_import as vrm_box
from agentic_complex_build import native_library, texture_mips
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


def bmp(pixels, down=False):
    h, w = pixels.shape[:2]; rows = b''.join(r[:, ::-1].tobytes()+bytes(-3*w % 4) for r in pixels[::1 if down else -1, :, :3])
    return b'BM'+struct.pack('<IHHI', 54+len(rows), 0, 0, 54)+struct.pack('<IiiHHIIiiII', 40, w, -h if down else h, 1, 24, 0, len(rows), 0, 0, 0, 0)+rows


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
