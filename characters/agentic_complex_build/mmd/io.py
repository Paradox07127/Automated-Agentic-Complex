"""MMD files, in their own left-handed space: VMD reader and sampler."""
import struct
import unicodedata
from dataclasses import dataclass, field
import numpy as np

from .rotation import slerp_quat

ENC = 'cp932'  # MMD writes Shift-JIS (Windows code page 932)
VMD_MAGIC = b'Vocaloid Motion Data 0002'
FPS = 30


def decode_name(raw):
    raw = raw.split(b'\0', 1)[0]
    # A name cut at the field width can end in half of a double-byte character.
    for cut in (len(raw), len(raw) - 1):
        try:
            return raw[:cut].decode(ENC)
        except UnicodeDecodeError:
            pass
    return raw.decode(ENC, 'replace')


def encode_name(name, width, errors='strict'):
    b = name.encode(ENC, errors)[:width]
    return b + b'\0' * (width - len(b))


def name_key(name, width=15):
    """Name as VMD can store it (15 bytes), used to match PMD bone names against VMD keys."""
    return decode_name(encode_name(name, width, 'replace'))  # a name decoded with U+FFFD must still give a key


def wide_key(name):
    """One key for a name's half- and full-width spellings: uploaders write 左足IK and 左足ＩＫ, 上半身2 and 上半身２."""
    return unicodedata.normalize('NFKC', name_key(name))


@dataclass
class BoneKey:
    name: str
    frame: int
    pos: tuple
    rot: tuple  # x, y, z, w
    interp: bytes = b''


@dataclass
class MorphKey:
    name: str
    frame: int
    weight: float


@dataclass
class Vmd:
    model: str = ''
    bones: list = field(default_factory=list)
    morphs: list = field(default_factory=list)
    cameras: list = field(default_factory=list)   # (frame, distance, pos3, rot3, interp24 bytes, fov, perspective)
    iks: list = field(default_factory=list)       # (frame, visible, [(ik bone name, enabled)])
    whole: bool = True                            # False: its end did not read and was left out


# A key's 64-byte interpolation block for a straight segment.
_ROW = [20] * 8 + [107] * 8
LINEAR = bytes(_ROW + sum((_ROW[k:] + [1] + [0] * (k - 1) for k in range(1, 4)), []))
# x1, y1, x2, y2 of X, Y, Z and the rotation in it, each from its own row: MMD writes a key's physics switch over bytes 2 and 3.
_CONTROLS = [[16 * channel + 4 * k for k in range(4)] for channel in range(4)]


def bezier(t, cp):
    """MMD bezier easing: solve x(s) = t on the curve (0,0),(x1,y1),(x2,y2),(1,1), return y(s).
    cp is (..., 4); its leading axes broadcast against t."""
    t, *controls = np.broadcast_arrays(np.asarray(t, float), *np.moveaxis(np.asarray(cp, float) / 127.0, -1, 0))
    out = t.copy()
    curved = ((controls[0] != controls[1]) | (controls[2] != controls[3])) & (t > 0) & (t < 1)  # elsewhere y = x
    t, (x1, y1, x2, y2) = t[curved], (c[curved] for c in controls)
    lo = np.zeros_like(t)
    hi = np.ones_like(t)
    for _ in range(32):  # to 2^-33; x(s) is monotonic for control points inside [0, 1]
        s = (lo + hi) / 2
        xs = 3 * (1 - s) ** 2 * s * x1 + 3 * (1 - s) * s * s * x2 + s ** 3
        lo = np.where(xs < t, s, lo)
        hi = np.where(xs < t, hi, s)
    s = (lo + hi) / 2
    out[curved] = 3 * (1 - s) ** 2 * s * y1 + 3 * (1 - s) * s * s * y2 + s ** 3
    return out


def parse_vmd(data):
    if not data.startswith(VMD_MAGIC):
        raise ValueError('not a VMD 0002 file')
    v = Vmd(model=decode_name(data[30:50]))
    o = 50

    def records(fmt, size):
        """(offset, fields) of each record of the next section; an older file ends before some sections."""
        nonlocal o
        if o + 4 > len(data):
            return
        n = struct.unpack_from('<I', data, o)[0]
        o += 4
        for _ in range(n):
            yield o, struct.unpack_from(fmt, data, o)
            o += size

    for at, (name, frame, *p) in records('<15sI7f', 111):
        v.bones.append(BoneKey(decode_name(name), frame, tuple(p[:3]), tuple(p[3:]), data[at + 47:at + 111]))
    for _, (name, frame, weight) in records('<15sIf', 23):
        v.morphs.append(MorphKey(decode_name(name), frame, weight))
    for _, (frame, distance, *p, interp, fov, orthographic) in records('<I7f24sIB', 61):
        v.cameras.append((frame, distance, tuple(p[:3]), tuple(p[3:]), interp, fov, orthographic))
    for size, fmt in ((28, '<I6f'), (9, '<IBf')):  # lights and self-shadows
        for _ in records(fmt, size):
            pass
    for at, (frame, visible, n) in records('<IBI', 9):
        v.iks.append((frame, visible, [(decode_name(data[k:k + 20]), bool(data[k + 20])) for k in range(at + 9, at + 9 + 21 * n, 21)]))
        o += 21 * n
    return v


def sample_vmd(v, frame_times, names):
    """{bone name: (pos (F,3), quat xyzw (F,4))} of the bones in names at the source frames frame_times (F,), file coordinates. A key's
    interpolation shapes the segment that ends at it; outside the keyed range the nearest key is held. A name the file spells
    exactly takes no other spelling's keys."""
    f, by = np.asarray(frame_times, float), {}
    there = {k.name for k in v.bones}
    other = {wide_key(n): n for n in names if n not in there}
    known = {n: n if n in names else other.get(wide_key(n)) for n in there}
    for k in v.bones:
        name = known[k.name]
        if name is not None: by.setdefault(name, {})[k.frame] = k  # of a repeated frame the last key, as MMD does on load
    out = {}
    for name, keys in by.items():
        ks = [keys[frame] for frame in sorted(keys)]
        kp = np.array([k.pos for k in ks], float)
        kq = np.array([k.rot for k in ks], float)
        kq /= np.linalg.norm(kq, axis=1, keepdims=True)
        if len(ks) == 1:
            out[name] = np.repeat(kp, len(f), 0), np.repeat(kq, len(f), 0)
            continue
        kf = np.array([k.frame for k in ks], float)
        i1 = np.clip(np.searchsorted(kf, f, side='right'), 1, len(ks) - 1)
        i0 = i1 - 1
        t = np.clip((f - kf[i0]) / (kf[i1] - kf[i0]), 0, 1)
        controls = b''.join(bytes(k.interp or LINEAR) for k in ks)
        cps = np.frombuffer(controls, np.uint8).reshape(len(ks), 64)[:, _CONTROLS].astype(float)
        u = bezier(t[:, None], cps[i1])  # (F, 4): X, Y, Z, R easing of each frame's segment
        out[name] = kp[i0] + (kp[i1] - kp[i0]) * u[:, :3], slerp_quat(kq[i0], kq[i1], u[:, 3:])
    return out


def last_frame(v):
    return max([k.frame for k in v.bones + v.morphs] + [k[0] for k in v.iks], default=0)


def ik_enabled(v, frame_times):
    """{wide_key of an ik bone: bool (F,)}; a property key holds until the next one, IK defaults to on."""
    out = {}
    for frame, _, states in sorted(v.iks, key=lambda x: x[0]):
        for name, enabled in states:
            out.setdefault(wide_key(name), np.ones(len(frame_times), bool))[frame_times >= frame] = enabled
    return out
