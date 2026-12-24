"""The 64-bit difference hash (dHash) XXMI computes on the GPU for a texture (DHash64Gpu.cpp), so that a mod's texture filter
(`match_dhash`, `match_confidence`) can be matched to the original texture it names."""
import math

import numpy as np

from .texture_mips import CODECS, pixels

# XXMI's [Rendering] dhash_mip_size: the shorter side of the smallest level it prefers to hash.
MIP_SIZE = 256


def sampled(fmt, width, height, data, u, v):
    """The bilinear, clamp-addressed RGBA samples of a level at arrays u, v, as a D3D11 view of the format returns them."""
    n, nb = CODECS[fmt][:2]; blocks, across = np.frombuffer(data, np.uint8).reshape(-1, nb), (width+n-1)//n
    x, y = u*width-.5, v*height-.5; x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int); fx, fy = (x-x0)[:, None], (y-y0)[:, None]

    def texel(x, y):
        x, y = x.clip(0, width-1), y.clip(0, height-1)
        return pixels(fmt, blocks[y//n*across+x//n])[np.arange(len(x)), y % n*n+x % n]
    # a+f*(b-a) keeps a flat region exactly flat, so equal neighbours never set a bit.
    def between(a, b, f):return a+f*(b-a)
    return between(between(texel(x0, y0), texel(x0+1, y0), fx), between(texel(x0, y0+1), texel(x0+1, y0+1), fx), fy)


def dhash(rd_format_name, levels):
    """The dHash of a texture whose levels are [(width, height, data)] from level 0 down, `rd_format_name` a CODECS key."""
    # The level XXMI hashes: the smallest whose shorter side is at least MIP_SIZE, else level 0.
    width, height, data = next((v for v in reversed(levels) if min(v[:2]) >= MIP_SIZE), levels[0])
    y, x = np.mgrid[:8, :9]; grey = sampled(rd_format_name, width, height, data, (x.ravel()+.5)/9, (y.ravel()+.5)/8).sum(-1).reshape(8, 9)
    h = sum(1 << int(i) for i in np.flatnonzero(grey[:, :-1] > grey[:, 1:]))
    if not h:
        # Flat image: the centre RGBA as 16-bit thermometer codes, R G in the high word, B A in the low.
        r, g, b, a = ((1 << math.floor(min(max(c, 0.0), 1.0)*16+0.5))-1 for c in sampled(rd_format_name, width, height, data, np.array([.5]), np.array([.5]))[0])
        h = (r << 16 | g) << 32 | b << 16 | a
    return h


def distance(a, b):
    """The Hamming distance of two dHashes; a zero hash is 64 from every other."""
    if (a == 0) != (b == 0):return 64
    return (a ^ b).bit_count()
