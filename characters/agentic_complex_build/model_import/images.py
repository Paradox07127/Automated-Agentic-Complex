"""The pixels of pictures and of BC7 blocks, and the BC7 blocks of a texture, through the library native/ builds (stb_image and bc7enc)."""
from concurrent.futures import ThreadPoolExecutor
import ctypes
import functools
import os
import weakref

import numpy as np

from .. import native_library
from .model import bad_model

# The largest side a texture keeps: the game's own character textures are 2048 or less.
MAX_SIDE = 2048
# The most pixels all the pictures of a model may hold together: 64 of the largest.
MAX_PIXELS = 64*MAX_SIDE**2
STRIP = 16
# The largest side of a texture that is too small to be worth compressing.
PLAIN = 64
# The decoded pictures still in use.
HELD = []


@functools.cache
def library():
    lib = ctypes.CDLL(native_library.path('image'))
    size = ctypes.POINTER(ctypes.c_int); lib.image_bc7.restype = lib.image_bc7_init.restype = lib.image_bc7_rgba.restype = None
    lib.image_info.argtypes = [ctypes.c_char_p, ctypes.c_int, size, size]
    lib.image_rgba.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
    lib.image_bc7.argtypes = [ctypes.c_void_p, *[ctypes.c_int]*4, ctypes.c_void_p]
    lib.image_bc7_rgba.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p]
    ptr, count = ctypes.c_void_p, ctypes.c_int
    lib.image_reach.restype = lib.image_tint.restype = lib.image_base.restype = lib.image_srgb.restype = None
    lib.image_reach.argtypes = [ptr, count, count, ctypes.c_float, ctypes.c_float, ptr, ptr, ptr, count]
    lib.image_tint.argtypes = [ptr, count, ptr, ptr]
    lib.image_muted.restype = None
    lib.image_muted.argtypes = [ptr, count, ctypes.c_float, ctypes.c_float, ptr]
    lib.image_base.argtypes = [ptr, count, count, count, ptr, ptr, ptr]
    lib.image_half.restype = None
    lib.image_half.argtypes = [ptr, count, count, ptr]
    lib.image_srgb.argtypes = [ptr, ptr, count, ptr, ptr, ptr]
    lib.image_bc7_init(); return lib


def room(size, label):
    """Refuse `size` more pixels than MAX_PIXELS leaves."""
    HELD[:] = [r for r in HELD if r() is not None]
    if size+sum(a.size//4 for r in HELD if (a := r()) is not None) > MAX_PIXELS:raise bad_model('images_too_large', label)


def hold(a, label):
    """Count a picture against MAX_PIXELS while it is in use."""
    room(a.size//4, label); HELD.append(weakref.ref(a)); return a


def blank(h, w, label):
    """An empty picture, refused before it takes memory."""
    room(w*h, label); return hold(np.empty((h, w, 4), np.uint8), label)


def decoder(data, label):
    """Reserve the output in file order. Return the estimated working bytes and the independent native decode."""
    if data[:4] == b'DDS ' or data[:4] == b'RIFF' and data[8:12] == b'WEBP':raise bad_model('image_format', label)
    width, height = ctypes.c_int(), ctypes.c_int()
    if not library().image_info(data, len(data), ctypes.byref(width), ctypes.byref(height)):raise bad_model('image', label)
    w, h, halvings = width.value, height.value, 0
    while max(w, h) >> halvings > MAX_SIDE:halvings += 1
    w, h = max(1, w >> halvings), max(1, h >> halvings); out = blank(h, w, label)
    def read():
        if not library().image_rgba(data, len(data), out.ctypes.data, out.nbytes, halvings):raise bad_model('image', label)
        return out
    return 2*len(data)+8*width.value*height.value, read


def decode(data, label):
    """The (height, width, 4) uint8 RGBA pixels of a PNG, JPEG, TGA or BMP file, halved until no side is over MAX_SIDE."""
    _, read = decoder(data, label); return read()


def resized(a, h, w):
    if a.shape[:2] == (h, w):return a
    return a[np.ix_(np.arange(h)*a.shape[0]//h, np.arange(w)*a.shape[1]//w)]


def halved(pixels):
    """Pixels averaged two by two; an odd last row or column joins the one before it."""
    pixels = pixels.astype(np.result_type(pixels, np.float32), copy=False)
    for axis in range(2):
        rows = np.moveaxis(pixels, axis, 0); n = len(rows)
        if n == 1:continue
        out = (rows[:n//2*2:2]+rows[1:n//2*2:2])/2
        if n % 2:out[-1] = (out[-1]*2+rows[-1])/3
        pixels = np.moveaxis(out, 0, axis)
    return pixels


@functools.cache
def workers(threads=None):return ThreadPoolExecutor(threads or os.cpu_count())


def compressed(levels, threads=None):
    """The BC7 bytes of each of (height, width, 4) uint8 levels, the same for any number of threads."""
    lib = library(); levels = [np.ascontiguousarray(a) for a in levels]; out = [np.empty(((a.shape[0]+3)//4, (a.shape[1]+3)//4*16), np.uint8) for a in levels]
    def strip(a, blocks, first):last = min(first+STRIP, len(blocks)); lib.image_bc7(a.ctypes.data, a.shape[1], a.shape[0], first, last, blocks[first:].ctypes.data)
    pool = workers(threads)
    for done in [pool.submit(strip, a, b, first) for a, b in zip(levels, out) for first in range(0, len(b), STRIP)]:done.result()
    return [b.tobytes() for b in out]


def bc7_pixels(blocks):
    """The (n, 16, 4) uint8 RGBA of (n, 16) BC7 bytes; a block of no mode is zeros."""
    out = np.empty((len(blocks), 16, 4), np.uint8); library().image_bc7_rgba(blocks.tobytes(), len(blocks), out.ctypes.data); return out


def stored(levels, color, plain=False):
    """(bytes, the fields of a texture reference that tell how they lie) of a texture's uint8 levels, largest first."""
    h, w = levels[0].shape[:2]; plain = plain or max(h, w) <= PLAIN; data = [a.tobytes() for a in levels] if plain else compressed(levels); mips, offset = [], 0
    for a, raw in zip(levels, data):mips.append(dict(level=len(mips), width=a.shape[1], height=a.shape[0], offset=offset, size=len(raw))); offset += len(raw)
    return b''.join(data), dict(width=w, height=h, rd_format_name=('R8G8B8A8_' if plain else 'BC7_')+('SRGB' if color else 'UNORM')+('' if plain else '_BLOCK'), mip_count=len(mips), mips=mips)
