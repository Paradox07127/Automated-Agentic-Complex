"""VMD writer that builds test fixtures."""
from pathlib import Path
import struct

from agentic_complex_build.mmd.io import LINEAR, VMD_MAGIC, encode_name


def write_vmd(v, path=None):
    out = bytearray(VMD_MAGIC + b'\0' * (30 - len(VMD_MAGIC)) + encode_name(v.model, 20))
    sec = [len(v.bones), len(v.morphs), len(v.cameras), len(v.lights), len(v.shadows), len(v.iks)]
    if any(sec[v.sections:]):
        raise ValueError('data in a section beyond Vmd.sections')
    for s in range(v.sections):
        out += struct.pack('<I', sec[s])
        if s == 0:
            for k in v.bones:
                interp = k.interp if k.interp else LINEAR
                out += encode_name(k.name, 15) + struct.pack('<I3f4f', k.frame, *k.pos, *k.rot) + bytes(interp)
        elif s == 1:
            for k in v.morphs:
                out += encode_name(k.name, 15) + struct.pack('<If', k.frame, k.weight)
        elif s == 2:
            for frame, dist, pos, rot, interp, fov, persp in v.cameras:
                out += struct.pack('<If3f3f', frame, dist, *pos, *rot) + bytes(interp) + struct.pack('<IB', fov, persp)
        elif s == 3:
            for frame, color, direction in v.lights:
                out += struct.pack('<I3f3f', frame, *color, *direction)
        elif s == 4:
            for frame, mode, dist in v.shadows:
                out += struct.pack('<IBf', frame, mode, dist)
        elif s == 5:
            for frame, visible, states in v.iks:
                out += struct.pack('<IBI', frame, visible, len(states))
                for name, enabled in states:
                    out += encode_name(name, 20) + bytes([1 if enabled else 0])
    if path is not None:
        Path(path).write_bytes(bytes(out))
    return bytes(out)


