"""Fill in the mip levels a texture lacks, its level 0 kept byte for byte: each new level is the 2x2 box filter of the one
above it, in linear light for an sRGB format and with a BC5 normal map's vectors renormalized, encoded again in the texture's
format. BC3 and BC5 take their endpoints from a block's range, which is adequate, not the best."""
import numpy as np

from .efmi_mod import mip_size
from .model_import import images
from .model_import.parts import linear, srgb
from .outfit_compose import TextureBlob


def bits(rows, width):
    """The 16 little-endian fields of `width` bits in each row of bytes."""
    value = np.zeros(len(rows), np.uint64)
    for i in range(rows.shape[1]):value |= rows[:, i].astype(np.uint64) << np.uint64(8*i)
    return (value[:, None] >> np.arange(0, 16*width, width, dtype=np.uint64) & np.uint64((1 << width)-1)).astype(np.intp)


def packed(fields, width):
    """The bytes whose bits() are `fields`."""
    value = np.bitwise_or.reduce(fields.astype(np.uint64) << np.arange(0, 16*width, width, dtype=np.uint64), axis=1)
    return value.astype('<u8')[:, None].view(np.uint8)[:, :2*width]


def bc4_decode(blocks):
    """The (n, 16) values 0..255 of n 8-byte BC4 blocks."""
    e0, e1 = blocks[:, 0, None].astype(float), blocks[:, 1, None].astype(float); i = np.arange(1, 7)
    five = ((5-i)*e0+i*e1)/5; five[:, 4], five[:, 5] = 0, 255
    return np.take_along_axis(np.hstack([e0, e1, np.where(e0 > e1, ((7-i)*e0+i*e1)/7, five)]), bits(blocks[:, 2:], 3), 1)


def bc4_encode(values):
    e0, e1 = np.rint(values.max(1, keepdims=True)), np.rint(values.min(1, keepdims=True))
    k = np.rint((values-e1)*7/np.maximum(e0-e1, 1)).clip(0, 7).astype(int)
    return np.hstack([e0.astype(np.uint8), e1.astype(np.uint8), packed(np.where(e0 > e1, np.array([1, 7, 6, 5, 4, 3, 2, 0])[k], 0), 3)])


def rgb565(c):return np.stack([(c >> 11) << 3 | c >> 13, (c >> 5 & 63) << 2 | c >> 9 & 3, (c & 31) << 3 | c >> 2 & 7], -1).astype(float)


def bc3_decode(blocks):
    """The (n, 16, 4) RGBA values of BC3 blocks; the color block always has four colors."""
    c0, c1 = (rgb565(c) for c in blocks[:, 8:12].copy().view('<u2').astype(int).T)
    colors = np.take_along_axis(np.stack([c0, c1, (2*c0+c1)/3, (c0+2*c1)/3], 1), bits(blocks[:, 12:], 2)[..., None], 1)
    return np.concatenate([colors, bc4_decode(blocks[:, :8])[..., None]], -1)


def bc3_encode(px):
    """BC3 blocks of (n, 16, 4) pixels, the color endpoints the ends of a block's principal axis."""
    rgb = px[..., :3]; mean = rgb.mean(1, keepdims=True); d = rgb-mean
    axis = np.linalg.eigh(d.transpose(0, 2, 1)@d)[1][..., -1:]; t = d@axis
    ends = [np.rint((mean+at*axis.transpose(0, 2, 1))[:, 0].clip(0, 255)*(31/255, 63/255, 31/255)).astype(int)@(2048, 32, 1) for at in (t.min(1, keepdims=True), t.max(1, keepdims=True))]
    c = np.sort(np.stack(ends, 1), 1)[:, ::-1]; e0, e1 = rgb565(c[:, 0]), rgb565(c[:, 1]); step = e1-e0
    along = np.einsum('nic,nc->ni', rgb-e0[:, None], step)/np.maximum((step*step).sum(1, keepdims=True), 1)
    return np.hstack([bc4_encode(px[..., 3]), c.astype('<u2').copy().view(np.uint8), packed(np.array([0, 2, 3, 1])[np.rint(3*along).clip(0, 3).astype(int)], 2)])


def bc5_decode(blocks):
    """BC5 blocks as (R, G, 0, 255) pixels."""
    out = np.zeros((len(blocks), 16, 4)); out[..., 0], out[..., 1], out[..., 3] = bc4_decode(blocks[:, :8]), bc4_decode(blocks[:, 8:]), 255; return out


def bc5_encode(px):return np.hstack([bc4_encode(px[..., 0]), bc4_encode(px[..., 1])])


# Format -> (block width, block bytes, decoder of (n, block bytes) blocks, encoder but for BC7 and plain pixels, sRGB, normal map).
CODECS = {'BC7_SRGB_BLOCK': (4, 16, images.bc7_pixels, None, True, False), 'BC7_UNORM_BLOCK': (4, 16, images.bc7_pixels, None, False, False),
          'BC5_UNORM_BLOCK': (4, 16, bc5_decode, bc5_encode, False, True), 'BC3_SRGB_BLOCK': (4, 16, bc3_decode, bc3_encode, True, False),
          'BC3_UNORM_BLOCK': (4, 16, bc3_decode, bc3_encode, False, False), 'R8G8B8A8_SRGB': (1, 4, lambda b: b[:, None], None, True, False),
          'R8G8B8A8_UNORM': (1, 4, lambda b: b[:, None], None, False, False)}


LINEAR = linear(np.arange(256)/255)


def pixels(fmt, blocks):
    """The (n, texels of a block, 4) RGBA of (n, block bytes) blocks, 0 to 1, the color linear for an sRGB format."""
    _, _, decode, _, color, _ = CODECS[fmt]; px = decode(blocks); out = px/255
    if color:out[..., :3] = LINEAR[px[..., :3]] if px.dtype == np.uint8 else linear(out[..., :3])
    return out


def values(fmt, level):
    """The channel values 0 to 255 of a level's texels."""
    return 255*(np.concatenate([srgb(level[..., :3]), level[..., 3:]], -1) if CODECS[fmt][4] else level).clip(0, 1)


def strips(work, rows):
    """[work(first row, row after the last)] of each 256 rows: a 4096 texture worked at once would take a gigabyte."""
    return list(images.workers(4).map(lambda k: work(k, min(k+256, rows)), range(0, rows, 256)))


def decode_level(fmt, data, width, height):
    """The (height, width, 4) texels of one level as pixels() gives them."""
    # The library fills its tables once, not in several strips at a time.
    if fmt.startswith('BC7_'):images.library()
    n, nb = CODECS[fmt][:2]; across, blocks = (width+n-1)//n, np.frombuffer(data, np.uint8).reshape(-1, nb); out = np.empty((-(-height//n)*n, across*n, 4), np.float32)
    def decode(k, end):out[k:end] = pixels(fmt, blocks[k//n*across:end//n*across]).reshape(-1, across, n, n, 4).swapaxes(1, 2).reshape(-1, across*n, 4)
    strips(decode, len(out)); return out[:height, :width]


def encode_level(fmt, level):
    """One level's bytes; a block past the level's edge repeats its last texel."""
    n, _, _, encode, _, _ = CODECS[fmt]
    if encode is None:px = np.rint(values(fmt, level)).astype(np.uint8); return px.tobytes() if n == 1 else images.compressed([px])[0]
    def encoded(k, end):
        px = values(fmt, level[k:end]); h, w = px.shape[:2]; px = np.pad(px, ((0, -h % n), (0, -w % n), (0, 0)), 'edge')
        return encode(px.reshape(-1, n, px.shape[1]//n, n, px.shape[2]).swapaxes(1, 2).reshape(-1, n*n, px.shape[2])).tobytes()
    return b''.join(strips(encoded, len(level)))


def halved(fmt, level):
    """The level below; a normal map's holds the x and y of its renormalized vectors alone."""
    # An odd last row joins the one before it, which a strip of its own could not.
    if len(level) > 256 and not len(level) % 2:return np.concatenate(strips(lambda k, end: halved(fmt, level[k:end]), len(level)))
    if not CODECS[fmt][5]:return images.halved(level)
    xy = 2*level[..., :2]-1; v = images.halved(np.concatenate([xy, np.sqrt(np.maximum(0, 1-(xy*xy).sum(-1, keepdims=True)))], -1))
    return (v[..., :2]/np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-6)+1)/2


def chain(fmt, width, height, count):
    """The mip records (level, width, height, offset, size) of `count` levels."""
    mips, offset = [], 0
    for level in range(count):
        w, h = max(1, width >> level), max(1, height >> level)
        mips.append(dict(level=level, width=w, height=h, offset=offset, size=mip_size(fmt, w, h))); offset += mips[-1]['size']
    return mips


def filled(blob, count):
    """`blob` with `count` levels, made from its level 0; one with as many is returned as it is."""
    if len(blob.mips) >= count:return blob
    m, fmt = blob.mips[0], blob.rd_format_name; data = [blob.data[m['offset']:m['offset']+m['size']]]; level = decode_level(fmt, data[0], blob.width, blob.height)
    for _ in range(1, count):level = halved(fmt, level); data.append(encode_level(fmt, level))
    return TextureBlob(b''.join(data), blob.width, blob.height, fmt, chain(fmt, blob.width, blob.height, count))
