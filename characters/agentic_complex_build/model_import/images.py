"""PNG and JPEG pixels, through the stb_image library native/ builds."""
import ctypes
import functools
from pathlib import Path
import sys

import numpy as np

from .. import native_library
from .model import bad_model

NATIVE = Path(__file__).resolve().parent/'native'
SOURCES = ('build.sh', 'build.bat', 'image.c', 'stb_image.h')
LIBRARY = 'image-decode.dll' if sys.platform == 'win32' else 'libimage-decode.dylib'
# The largest side a texture keeps: the game's own character textures are 2048 or less.
MAX_SIDE = 2048


@functools.cache
def library():
    lib = ctypes.CDLL(str(native_library.dev_library('image-decode', NATIVE, SOURCES, 'build', LIBRARY)))
    size = ctypes.POINTER(ctypes.c_int)
    lib.image_info.argtypes = [ctypes.c_char_p, ctypes.c_int, size, size]
    lib.image_rgba.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
    return lib


def decode(data, label):
    """The (height, width, 4) uint8 RGBA pixels of a PNG or JPEG file's bytes, halved until no side is over MAX_SIDE."""
    width, height = ctypes.c_int(), ctypes.c_int()
    if not library().image_info(data, len(data), ctypes.byref(width), ctypes.byref(height)):raise bad_model('image', label)
    out = np.empty((height.value, width.value, 4), np.uint8)
    if not library().image_rgba(data, len(data), out.ctypes.data, out.nbytes):raise bad_model('image', label)
    while max(out.shape[:2]) > MAX_SIDE:out = np.rint(halved(out.astype(np.float32))).astype(np.uint8)
    return out


def halved(pixels):
    """(height, width, channels) pixels averaged two by two; an odd last row or column joins the one before it."""
    h, w = pixels.shape[:2]
    if h > 1:pixels = (pixels[:h//2*2:2]+pixels[1:h//2*2:2])/2
    if w > 1:pixels = (pixels[:, :w//2*2:2]+pixels[:, 1:w//2*2:2])/2
    return pixels
