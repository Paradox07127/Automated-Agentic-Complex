"""VMD writer that builds test fixtures."""
from pathlib import Path
import struct

from agentic_complex_build.mmd.io import LINEAR, VMD_MAGIC, encode_name


def write_vmd(v, path=None):
    out = bytearray(VMD_MAGIC + b'\0' * (30 - len(VMD_MAGIC)) + encode_name(v.model, 20))
    out += struct.pack('<I', len(v.bones))
    for k in v.bones:
        out += encode_name(k.name, 15) + struct.pack('<I3f4f', k.frame, *k.pos, *k.rot) + bytes(k.interp or LINEAR)
    out += struct.pack('<I', len(v.morphs))
    for k in v.morphs:
        out += encode_name(k.name, 15) + struct.pack('<If', k.frame, k.weight)
    out += struct.pack('<I', len(v.cameras))
    for frame, dist, pos, rot, interp, fov, persp in v.cameras:
        out += struct.pack('<If3f3f', frame, dist, *pos, *rot) + bytes(interp) + struct.pack('<IB', fov, persp)
    out += struct.pack('<III', 0, 0, len(v.iks))  # no lights, no shadows
    for frame, visible, states in v.iks:
        out += struct.pack('<IBI', frame, visible, len(states))
        for name, enabled in states:
            out += encode_name(name, 20) + bytes([1 if enabled else 0])
    if path is not None:
        Path(path).write_bytes(bytes(out))
    return bytes(out)


