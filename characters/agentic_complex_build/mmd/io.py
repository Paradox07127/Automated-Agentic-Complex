"""MMD files, in their own left-handed space: VMD reader and sampler, PMD (bones + IK) reader."""
import struct
from dataclasses import dataclass, field
from pathlib import Path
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


# A key's 64-byte interpolation block for a straight segment.
_ROW = [20] * 8 + [107] * 8
LINEAR = bytes(_ROW + sum((_ROW[k:] + [1] + [0] * (k - 1) for k in range(1, 4)), []))


def bezier(t, cp):
    """MMD bezier easing: solve x(s) = t on the curve (0,0),(x1,y1),(x2,y2),(1,1), return y(s).
    cp is (..., 4); its leading axes broadcast against t."""
    x1, y1, x2, y2 = np.moveaxis(np.asarray(cp, float) / 127.0, -1, 0)
    t = np.asarray(t, float)
    lo = np.zeros_like(t)
    hi = np.ones_like(t)
    for _ in range(50):  # x(s) is monotonic for control points inside [0, 1]
        s = (lo + hi) / 2
        xs = 3 * (1 - s) ** 2 * s * x1 + 3 * (1 - s) * s * s * x2 + s ** 3
        lo = np.where(xs < t, s, lo)
        hi = np.where(xs < t, hi, s)
    s = (lo + hi) / 2
    return 3 * (1 - s) ** 2 * s * y1 + 3 * (1 - s) * s * s * y2 + s ** 3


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


def sample_vmd(v, frame_times):
    """{bone name: (pos (F,3), quat xyzw (F,4))} at the source frames frame_times (F,), file coordinates. A key's
    interpolation shapes the segment that ends at it; outside the keyed range the nearest key is held."""
    f, by = np.asarray(frame_times, float), {}
    for k in v.bones:
        by.setdefault(k.name, {})[k.frame] = k  # of a repeated frame the last key, as MMD does on load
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
        controls = b''.join(bytes((k.interp or LINEAR)[:16]) for k in ks)
        cps = np.frombuffer(controls, np.uint8).reshape(len(ks), 4, 4).transpose(0, 2, 1).astype(float)
        u = bezier(t[:, None], cps[i1])  # (F, 4): X, Y, Z, R easing of each frame's segment
        out[name] = kp[i0] + (kp[i1] - kp[i0]) * u[:, :3], slerp_quat(kq[i0], kq[i1], u[:, 3:])
    return out


def last_frame(v):
    return max([k.frame for k in v.bones + v.morphs] + [k[0] for k in v.iks], default=0)


def detect_source_fps(v, morph_vmd=None):
    """The VMD's authoring frame rate, 30.0 or 60.0, from its key cadence and an optional paired 30 fps morph VMD."""
    body_max = max((k.frame for k in v.bones), default=0)
    if morph_vmd is not None and morph_vmd.morphs:
        morph_max = max(k.frame for k in morph_vmd.morphs)
        if body_max >= 120 and morph_max >= 30:
            if 1.75 <= body_max / morph_max <= 2.25:
                return 60.0
            if 0.75 <= body_max / morph_max <= 1.25:
                return float(FPS)
    by = {}
    for k in v.bones:
        by.setdefault(k.name, set()).add(k.frame)
    steps = np.concatenate([np.zeros(0)] + [np.diff(sorted(frames)) for frames in by.values() if len(frames) >= 120])
    return 60.0 if len(steps) >= 500 and np.mean(steps == 1) >= 0.85 and body_max >= 3600 else float(FPS)


def ik_enabled(v, frame_times):
    """{ik bone name: bool (F,)}; a property key holds until the next one, IK defaults to on."""
    out = {}
    for frame, _, states in sorted(v.iks, key=lambda x: x[0]):
        for name, enabled in states:
            out.setdefault(name, np.ones(len(frame_times), bool))[frame_times >= frame] = enabled
    return out


@dataclass
class PmdBone:
    name: str
    parent: int  # -1 = none (0xFFFF in file)
    tail: int
    type: int
    ik: int
    pos: tuple


@dataclass
class PmdIK:
    bone: int      # IK bone (e.g. 左足ＩＫ), its position is the goal
    target: int    # effector moved onto the goal (e.g. 左足首)
    iterations: int
    limit: float   # raw control weight; three.js MMDLoader uses limit * 4 as the per-step angle cap in radians
    chain: list    # link bones, effector side first


@dataclass
class Pmd:
    name: str = ''
    bones: list = field(default_factory=list)
    iks: list = field(default_factory=list)


def read_pmd(path):
    data = Path(path).read_bytes()
    if data[:3] != b'Pmd':
        raise ValueError('not a PMD file')
    p = Pmd(name=decode_name(data[7:27]))
    o = 283
    for size in (38, 2, 70):  # vertices, face indices, materials
        o += 4 + size * struct.unpack_from('<I', data, o)[0]
    nb = struct.unpack_from('<H', data, o)[0]
    o += 2
    for _ in range(nb):
        name = decode_name(data[o:o + 20])
        parent, tail, typ, ik, x, y, z = struct.unpack_from('<HHBH3f', data, o + 20)
        p.bones.append(PmdBone(name, -1 if parent == 0xFFFF else parent, tail, typ, ik, (x, y, z)))
        o += 39
    nik = struct.unpack_from('<H', data, o)[0]
    o += 2
    for _ in range(nik):
        bone, target, length, iters, limit = struct.unpack_from('<HHBHf', data, o)
        o += 11
        chain = list(struct.unpack_from('<%dH' % length, data, o))
        o += 2 * length
        p.iks.append(PmdIK(bone, target, iters, limit, chain))
    return p
