"""The pixels of a model's pictures and the BC7 blocks of its textures, through the library native/ builds (stb_image and bc7enc)."""
from concurrent.futures import ThreadPoolExecutor
import ctypes
import functools
import os
from pathlib import Path
import sys
import weakref

import numpy as np

from .. import native_library
from .model import bad_model

NATIVE = Path(__file__).resolve().parent/'native'
SOURCES = ('build.sh', 'build.bat', 'image.c', 'stb_image.h', 'bc7enc.c', 'bc7enc.h')
LIBRARY = 'image-decode.dll' if sys.platform == 'win32' else 'libimage-decode.dylib'
# The largest side a texture keeps: the game's own character textures are 2048 or less.
MAX_SIDE = 2048
# The most pixels all the pictures of a model may hold together: 64 of the largest.
MAX_PIXELS = 64*MAX_SIDE**2
# The rows of blocks a thread encodes at a time.
STRIP = 16
# The largest side of a texture that is too small to be worth compressing.
PLAIN = 64
# The decoded pictures still in use.
HELD = []


@functools.cache
def library():
    """The library AAC_IMAGE_LIB names (the app's), else a checkout's own."""
    lib = ctypes.CDLL(os.environ.get('AAC_IMAGE_LIB') or str(native_library.dev_library('image-decode', NATIVE, SOURCES, 'build', LIBRARY)))
    size = ctypes.POINTER(ctypes.c_int); lib.image_bc7.restype = lib.image_bc7_init.restype = None
    lib.image_info.argtypes = [ctypes.c_char_p, ctypes.c_int, size, size]
    lib.image_rgba.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
    lib.image_bc7.argtypes = [ctypes.c_void_p, *[ctypes.c_int]*4, ctypes.c_void_p]
    lib.image_bc7_init(); return lib


def new_model():
    """Gives the model read next all of MAX_PIXELS: the pictures of models read before no longer count."""
    HELD.clear()


def decode(data, label):
    """The (height, width, 4) uint8 RGBA pixels of the bytes of a PNG, JPEG, TGA or BMP file, halved until no side is over MAX_SIDE."""
    if data[:4] == b'DDS ' or data[:4] == b'RIFF' and data[8:12] == b'WEBP':raise bad_model('image_format', label)
    width, height = ctypes.c_int(), ctypes.c_int()
    if not library().image_info(data, len(data), ctypes.byref(width), ctypes.byref(height)):raise bad_model('image', label)
    w, h, halvings = width.value, height.value, 0
    while max(w, h) >> halvings > MAX_SIDE:halvings += 1
    w, h = max(1, w >> halvings), max(1, h >> halvings); HELD[:] = [r for r in HELD if r() is not None]
    if w*h+sum(a.size//4 for r in HELD if (a := r()) is not None) > MAX_PIXELS:raise bad_model('images_too_large', label)
    out = np.empty((h, w, 4), np.uint8)
    if not library().image_rgba(data, len(data), out.ctypes.data, out.nbytes, halvings):raise bad_model('image', label)
    HELD.append(weakref.ref(out)); return out


def halved(pixels):
    """(height, width, channels) pixels averaged two by two; an odd last row or column joins the one before it."""
    pixels = pixels.astype(np.result_type(pixels, np.float32), copy=False)
    for axis in range(2):
        rows = np.moveaxis(pixels, axis, 0); n = len(rows)
        if n == 1:continue
        out = (rows[:n//2*2:2]+rows[1:n//2*2:2])/2
        if n % 2:out[-1] = (out[-1]*2+rows[-1])/3
        pixels = np.moveaxis(out, 0, axis)
    return pixels


def compressed(levels, threads=None):
    """The BC7 bytes of each of (height, width, 4) uint8 levels, the same for any number of threads."""
    lib = library(); levels = [np.ascontiguousarray(a) for a in levels]; out = [np.empty(((a.shape[0]+3)//4, (a.shape[1]+3)//4*16), np.uint8) for a in levels]
    def strip(a, blocks, first):last = min(first+STRIP, len(blocks)); lib.image_bc7(a.ctypes.data, a.shape[1], a.shape[0], first, last, blocks[first:].ctypes.data)
    with ThreadPoolExecutor(threads or os.cpu_count()) as pool:
        for done in [pool.submit(strip, a, b, first) for a, b in zip(levels, out) for first in range(0, len(b), STRIP)]:done.result()
    return [b.tobytes() for b in out]


def stored(levels, color, plain=False):
    """(bytes, the fields of a texture reference that tell how they lie) of a texture's uint8 levels, largest first: BC7, or plain pixels."""
    h, w = levels[0].shape[:2]; plain = plain or max(h, w) <= PLAIN; data = [a.tobytes() for a in levels] if plain else compressed(levels); mips, offset = [], 0
    for a, raw in zip(levels, data):mips.append(dict(level=len(mips), width=a.shape[1], height=a.shape[0], offset=offset, size=len(raw))); offset += len(raw)
    return b''.join(data), dict(width=w, height=h, rd_format_name=('R8G8B8A8_' if plain else 'BC7_')+('SRGB' if color else 'UNORM')+('' if plain else '_BLOCK'), mip_count=len(mips), mips=mips)
