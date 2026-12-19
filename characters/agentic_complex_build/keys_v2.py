"""Lossless EFKEY001 <-> EFKEY002 conversion for baked actor clip keys.

EFKEY002 keeps only what EFKEY001 keys carry beyond derivable data: values, plus
frame indices or times where the curve is not on the clip's frame grid. Tangents
are the linear slopes between keys, or else one stored f32 per segment (key k's out
tangent is key k+1's in tangent; end tangents zero); weights one per file, weighted
mode 0.

Layout (little endian):
  header 40 B: magic 'EFKEY002', codec u32 (0 raw, 1 LZFSE), frame_count u32,
    frame_rate f32, length f32, curve_count u32, payload bytes u32 (decoded),
    in_weight f32, out_weight f32
  curve table 16 B each, in the clip JSON's curve order: node u16, attribute u8
    (0 position, 1 rotation, 2 scale), component u8, kind u8, 3 zero bytes,
    count u32, payload offset u32
  payload, curve-major: const -> 1 f32 (time 0); uniform -> frame_count f32 at
    float32(k / frame_rate); sparse -> u16 frame[count] + f32[count];
    explicit -> f32 time[count] + f32[count]; kinds 4-6 are kinds 1-3 followed by
    f32 tangent[count-1], the bit-exact EFKEY001 tangents of each segment

Codec 1 is written with macOS libcompression and read on every platform with the vendored LZFSE decoder
(motion_import/native/lzfse) as a shared library: the one AAC_LZFSE_LIB names (the app's), else dev_library().

Usage: python3 -I keys_v2.py --check <dir> [--lzfse]
"""
from collections import Counter
import ctypes
import functools
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys

import numpy as np

MAGIC1, MAGIC2 = b'EFKEY001', b'EFKEY002'
KEY = np.dtype([('t', '<f4'), ('v', '<f4'), ('i', '<f4'), ('o', '<f4'), ('wi', '<f4'), ('wo', '<f4'), ('m', '<u4')])
HEADER = struct.Struct('<8sIIffIIff')
ENTRY = struct.Struct('<HBBB3xII')
ENTRY_DTYPE = np.dtype([('node', '<u2'), ('attribute', 'u1'), ('component', 'u1'), ('kind', 'u1'), ('pad', 'V3'), ('count', '<u4'), ('offset', '<u4')])
ATTRIBUTES = ('position', 'rotation', 'scale')
CONST, UNIFORM, SPARSE, EXPLICIT = range(4)
TANGENTS = 3
RAW, LZFSE = 0, 1
_LZFSE_ALGORITHM = 0x801
NATIVE = Path(__file__).resolve().parent / 'motion_import' / 'native'
# Hashed in this order; the build scripts are part of the library's identity.
LZFSE_SOURCES = ('build_lzfse.sh', 'build_lzfse.bat', *('lzfse/' + name for name in (
    'lzfse.h', 'lzfse_decode.c', 'lzfse_decode_base.c', 'lzfse_fse.c', 'lzfse_fse.h', 'lzfse_internal.h', 'lzfse_tunables.h',
    'lzvn_decode_base.c', 'lzvn_decode_base.h')))
# MSVC on Windows, clang on macOS: the systems' own toolchains.
LZFSE_LIB = 'lzfse-decode.dll' if sys.platform == 'win32' else 'liblzfse-decode.dylib'


def _libcompression():
    """macOS libcompression, the LZFSE encoder; None elsewhere."""
    try:
        lib = ctypes.CDLL('/usr/lib/libcompression.dylib')
    except OSError:
        return None
    lib.compression_encode_buffer.restype = ctypes.c_size_t
    lib.compression_encode_buffer.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t,
                                              ctypes.c_void_p, ctypes.c_int]
    return lib


_LIB = _libcompression()


def lzfse_available():
    """Whether encode can write codec 1."""
    return _LIB is not None


def _lzfse(function, data, capacity):
    source = ctypes.create_string_buffer(bytes(data), len(data))
    target = ctypes.create_string_buffer(capacity)
    size = function(target, capacity, source, len(data), None, _LZFSE_ALGORITHM)
    return target.raw[:size]


@functools.cache
def _lzfse_decoder(path):
    """lzfse_decode_buffer of the LZFSE decoder library motion_import/native/build_lzfse.sh or .bat builds; OSError, which
    no caller takes for a bad payload, when it does not load."""
    function = ctypes.CDLL(path).lzfse_decode_buffer
    function.restype = ctypes.c_size_t
    function.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p]
    return function


def dev_library():
    """A checkout's LZFSE decoder library: characters/.build/lzfse/<first 16 hex of the sha256 over LZFSE_SOURCES>/LZFSE_LIB,
    built there first when missing; OSError with the build's output when that fails."""
    sha = hashlib.sha256()
    for name in LZFSE_SOURCES: sha.update((NATIVE / name).read_bytes())
    library = NATIVE.parents[2] / '.build' / 'lzfse' / sha.hexdigest()[:16] / LZFSE_LIB
    if not library.exists():
        library.parent.mkdir(parents=True, exist_ok=True)
        partial = library.with_name(f'partial-{os.getpid()}-{LZFSE_LIB}')
        script = ['cmd', '/d', '/c', 'call', str(NATIVE / 'build_lzfse.bat')] if sys.platform == 'win32' else ['bash', str(NATIVE / 'build_lzfse.sh')]
        built = subprocess.run([*script, str(partial)], stdin=subprocess.DEVNULL, capture_output=True, encoding='utf-8', errors='replace')
        if built.returncode: raise OSError('building the LZFSE decoder failed: ' + (built.stdout + built.stderr).strip())
        # Another process may have built it first, and Windows cannot replace a DLL it has loaded.
        if library.exists(): partial.unlink()
        else: os.replace(partial, library)
    return library


def _lzfse_decode(data, capacity):
    path = os.environ.get('AAC_LZFSE_LIB') or str(dev_library())
    source = ctypes.create_string_buffer(bytes(data), len(data))
    target = ctypes.create_string_buffer(capacity)
    size = _lzfse_decoder(path)(target, capacity, source, len(data), None)
    return target.raw[:size]


def _slopes(t, v):
    """Matches the writers: float32 keys, slope in double, rounded to float32."""
    t, v = t.astype(np.float64), v.astype(np.float64)
    return ((v[1:]-v[:-1])/(t[1:]-t[:-1])).astype(np.float32)


def _ordered(values):
    bits = values.astype(np.float32).view(np.int32).astype(np.int64)
    return np.where(bits < 0, -(bits & 0x7fffffff), bits)


def _ulps(a, b):
    return np.abs(_ordered(a)-_ordered(b))


def _bits(values):
    return values.astype(np.float32).view(np.uint32)


def _need(ok, message):
    if not ok:
        raise ValueError(message)


def encode(efkey001, clip, lzfse=False):
    """`clip` is the clip JSON (frame_rate, length and the curve table)."""
    _need(efkey001[:8] == MAGIC1 and (len(efkey001)-8) % 28 == 0, 'not an EFKEY001 payload')
    keys = np.frombuffer(efkey001, KEY, offset=8)
    rate = np.float32(clip['frame_rate'])
    fr = float(rate)
    _need(np.isfinite(rate) and rate > 0, 'invalid frame rate')
    _need(not len(keys) or (np.all(keys['m'] == 0) and np.all(_bits(keys['wi']) == _bits(keys['wi'][:1]))
                            and np.all(_bits(keys['wo']) == _bits(keys['wo'][:1]))), 'keys carry weighted tangents')
    weights = (keys['wi'][0], keys['wo'][0]) if len(keys) else (np.float32(1/3), np.float32(1/3))
    rows, offset = [], 8
    for c in clip['curves']:
        count = c['count']
        _need(c['stride'] == 28 and c['offset'] == offset and count > 0, 'curve table does not tile the key payload in order')
        _need(c['attribute'] in ATTRIBUTES and 0 <= c['node'] <= 0xffff and 0 <= c['component'] <= 3, 'curve target out of range')
        k = keys[(offset-8)//28:(offset-8)//28+count]
        offset += 28*count
        name = '%s/%s/%s' % (c['node'], c['attribute'], c['component'])
        t, v = k['t'], k['v']
        _need(np.all(np.isfinite(t)) and np.all(np.isfinite(v)) and np.all(np.diff(t.astype(np.float64)) > 0)
              and not np.any(np.isnan(k['i'])) and not np.any(np.isnan(k['o'])), name+': malformed keys')
        _need(_bits(k['i'][:1])[0] == 0 and _bits(k['o'][-1:])[0] == 0, name+': end tangents are not zero')
        tangents = None
        if count > 1:
            s = _slopes(t, v)
            exact = np.array_equal(_bits(s), _bits(k['i'][1:])) and np.array_equal(_bits(s), _bits(k['o'][:-1]))
            if not exact and np.array_equal(_bits(k['i'][1:]), _bits(k['o'][:-1])):
                tangents = k['o'][:-1]
            elif not exact:
                # In and out tangents differ per segment: only the recomputed slope fits, so accept it within 1 ulp.
                _need(int(max(_ulps(s, k['i'][1:]).max(), _ulps(s, k['o'][:-1]).max())) <= 1,
                      name+': tangents are neither the linear slopes nor one per segment')
        frames = np.rint(t.astype(np.float64)*fr).astype(np.int64)
        on_grid = bool(frames[0] >= 0 and np.array_equal(_bits((frames/fr).astype(np.float32)), _bits(t)))
        rows.append((c, t, v, frames, on_grid, tangents))
    _need(offset == len(efkey001), 'key payload has bytes outside the curve table')
    frame_count = max([int(f[-1])+1 for _, t, _, f, grid, _ in rows if grid and len(t) > 1], default=0)
    table, payload = [], []
    size = 0
    for c, t, v, frames, on_grid, tangents in rows:
        count = len(t)
        if count == 1 and _bits(t)[0] == 0:
            kind, data = CONST, [v.tobytes()]
        elif count > 1 and on_grid and count == frame_count and np.array_equal(frames, np.arange(count)):
            kind, data = UNIFORM, [v.tobytes()]
        elif count > 1 and on_grid and frames[-1] <= 0xffff:
            kind, data = SPARSE, [frames.astype('<u2').tobytes(), v.tobytes()]
        else:
            kind, data = EXPLICIT, [t.tobytes(), v.tobytes()]
        if tangents is not None:
            kind, data = kind+TANGENTS, data+[tangents.tobytes()]
        table.append(ENTRY.pack(c['node'], ATTRIBUTES.index(c['attribute']), c['component'], kind, count, size))
        payload += data
        size += sum(len(d) for d in data)
    payload = b''.join(payload)
    codec, stored = RAW, payload
    if lzfse and payload and lzfse_available():
        packed = _lzfse(_LIB.compression_encode_buffer, payload, len(payload)+len(payload)//4+65536)
        if packed:
            codec, stored = LZFSE, packed
    header = HEADER.pack(MAGIC2, codec, frame_count, rate, np.float32(clip['length']), len(rows), len(payload), *weights)
    return header+b''.join(table)+stored


def decode(efkey002):
    """Rebuild the EFKEY001 bytes the clip JSON's curve offsets refer to."""
    _need(len(efkey002) >= HEADER.size and efkey002[:8] == MAGIC2, 'not an EFKEY002 payload')
    _, codec, frame_count, rate, _, count, raw_bytes, in_weight, out_weight = HEADER.unpack_from(efkey002)
    end = HEADER.size+ENTRY.size*count
    _need(codec in (RAW, LZFSE) and len(efkey002) >= end, 'invalid EFKEY002 header')
    if codec == RAW:
        payload = efkey002[end:]
    else:
        payload = _lzfse_decode(efkey002[end:], raw_bytes+1)
    _need(len(payload) == raw_bytes, 'payload size disagrees with the header')
    table = np.frombuffer(efkey002, ENTRY_DTYPE, count, HEADER.size)
    kind, n, offset = table['kind'].astype(np.int64), table['count'].astype(np.int64), table['offset'].astype(np.int64)
    layout = np.where(kind > EXPLICIT, kind-TANGENTS, kind)
    tangents = offset+np.choose(np.minimum(layout, EXPLICIT), [np.full_like(n, 4), 4*n, 6*n, 8*n])
    size = tangents+np.where(kind > EXPLICIT, 4*(n-1), 0)
    _need(np.all((offset == np.concatenate([[0], size[:-1]])) & (kind <= EXPLICIT+TANGENTS) & (n > 0)
                 & ((kind != CONST) | (n == 1)) & ((layout != UNIFORM) | (n == frame_count)) & ((kind <= EXPLICIT) | (n > 1))),
          'invalid curve table entry')
    _need((size[-1] if count else 0) == raw_bytes, 'payload has bytes outside the curve table')
    data = np.frombuffer(payload, np.uint8)

    def at(where, dtype):
        """The dtype values at the byte offsets where of the payload, which need not be aligned."""
        width = np.dtype(dtype).itemsize
        return np.ascontiguousarray(data[where[:, None]+np.arange(width)]).view(dtype).ravel()
    first = np.concatenate([[0], np.cumsum(n)[:-1]])
    k, curve = np.arange(n.sum())-np.repeat(first, n), np.repeat(np.arange(count), n)
    kl, ko, kn = layout[curve], offset[curve], n[curve]
    keys = np.zeros(len(k), KEY)
    t = (k/float(rate)).astype(np.float32)  # CONST keys are k == 0: time 0
    sparse, explicit = kl == SPARSE, kl == EXPLICIT
    t[sparse] = (at(ko[sparse]+2*k[sparse], '<u2')/float(rate)).astype(np.float32)
    t[explicit] = at(ko[explicit]+4*k[explicit], '<f4')
    keys['t'] = t
    keys['v'] = at(ko+np.choose(np.minimum(kl, EXPLICIT), [0, 0, 2*kn, 4*kn])+4*k, '<f4')
    keys['wi'], keys['wo'] = in_weight, out_weight
    seg = np.flatnonzero(k < kn-1)
    stored = kind[curve[seg]] > EXPLICIT
    t64, v64 = keys['t'].astype(np.float64), keys['v'].astype(np.float64)
    slope = ((v64[seg+1]-v64[seg])/(t64[seg+1]-t64[seg])).astype(np.float32)  # _slopes of each segment
    slope[stored] = at(tangents[curve[seg[stored]]]+4*k[seg[stored]], '<f4')
    keys['o'][seg], keys['i'][seg+1] = slope, slope
    return MAGIC1+keys.tobytes()


def curve_table(efkey002, wrap):
    """Describe decoded EFKEY001 curve offsets when the runtime clip stores its table in EFKEY002."""
    _need(efkey002[:8] == MAGIC2 and len(efkey002) >= HEADER.size, 'invalid EFKEY002 header')
    _need(len(wrap) == 2, 'invalid EFKEY002 curve_wrap')
    count = HEADER.unpack_from(efkey002)[5]
    _need(count <= (len(efkey002) - HEADER.size) // ENTRY.size, 'truncated EFKEY002 curve table')
    curves, offset = [], 8
    for index in range(count):
        node, attribute, component, _, n, _ = ENTRY.unpack_from(efkey002, HEADER.size + ENTRY.size * index)
        _need(attribute < len(ATTRIBUTES) and component < (4 if attribute == 1 else 3), 'invalid EFKEY002 channel')
        curves.append(dict(node=node, attribute=ATTRIBUTES[attribute], component=component,
                           offset=offset, count=n, stride=28, pre_wrap=wrap[0], post_wrap=wrap[1]))
        offset += 28*n
    return curves


def same_keys(a, b):
    """Bit-identical keys, except tangents may differ by one float32 ulp."""
    if a == b:
        return True
    if len(a) != len(b) or a[:8] != b[:8] or (len(a)-8) % 28:
        return False
    x, y = np.frombuffer(a, KEY, offset=8), np.frombuffer(b, KEY, offset=8)
    return all(np.array_equal(x[f].view(np.uint32), y[f].view(np.uint32)) for f in ['t', 'v', 'wi', 'wo', 'm']) \
        and int(max(_ulps(x['i'], y['i']).max(), _ulps(x['o'], y['o']).max())) <= 1


def check(directory, lzfse=False):
    """Round-trip every *.keys under `directory`; reads only."""
    root = Path(directory)
    clips = {}
    for path in sorted(root.rglob('*.json')):
        clip = json.loads(path.read_text())
        if isinstance(clip, dict) and 'keys' in clip and 'curves' in clip and not clip.get('source_time_range'):
            clips[path.parent/Path(clip['keys']['file']).name] = clip
    count = before = after = mismatches = 0
    refused = Counter()
    for path in sorted(root.rglob('*.keys')):
        data = path.read_bytes()
        count += 1
        before += len(data)
        try:
            _need(path in clips, 'no clip JSON names this key file')
            packed = encode(data, clips[path], lzfse)
        except ValueError as error:
            refused[str(error).split(': ')[-1]] += 1
            after += len(data)
            continue
        after += len(packed)
        mismatches += not same_keys(decode(packed), data)
    return count, before, after, mismatches, refused


def main(argv):
    if len(argv) not in (2, 3) or argv[0] != '--check' or argv[2:] not in ([], ['--lzfse']):
        print(__doc__.strip().splitlines()[-1], file=sys.stderr)
        return 2
    lzfse = argv[2:] == ['--lzfse']
    if lzfse and not lzfse_available():
        print('LZFSE unavailable: writing codec 0', file=sys.stderr)
    count, before, after, mismatches, refused = check(argv[1], lzfse)
    print('%d clips, %d -> %d, %d mismatches' % (count, before, after, mismatches))
    if refused:
        print('%d clips not encodable, kept as EFKEY001 in the total: %s' % (sum(refused.values()), dict(refused)))
    return 1 if mismatches or refused else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
