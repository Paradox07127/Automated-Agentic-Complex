"""Lossless EFKEY001 <-> EFKEY002 conversion for baked actor clip keys.

EFKEY002, little endian:
  header 40 B: magic 'EFKEY002', codec u32 (0 raw, 1 zlib), frame_count u32, frame_rate f32, length f32, curve_count u32,
    payload bytes u32 (decoded), in_weight f32, out_weight f32
  curve table 16 B each, in the clip JSON's curve order: node u16, attribute u8 (0 position, 1 rotation, 2 scale),
    component u8, kind u8, 3 zero bytes, count u32, payload offset u32
  payload, curve-major: const -> 1 f32 (time 0); uniform -> frame_count f32 at float32(k / frame_rate);
    sparse -> u16 frame[count] + f32[count]; explicit -> f32 time[count] + f32[count]; kinds 4-6 are kinds 1-3 followed by
    f32 tangent[count-1], the EFKEY001 tangents of each segment, which else are its slope; smooth -> sparse followed by
    f32 tangent[count], the tangent of each key on both its sides

The bytes of a codec 1 payload stand by their place in a 4-byte word, all first bytes before all second ones; container.write makes it.
"""
import struct
import zlib

import numpy as np

from .common import need

MAGIC1, MAGIC2 = b'EFKEY001', b'EFKEY002'
KEY = np.dtype([('t', '<f4'), ('v', '<f4'), ('i', '<f4'), ('o', '<f4'), ('wi', '<f4'), ('wo', '<f4'), ('m', '<u4')])
HEADER = struct.Struct('<8sIIffIIff')
ENTRY = struct.Struct('<HBBB3xII')
ENTRY_DTYPE = np.dtype([('node', '<u2'), ('attribute', 'u1'), ('component', 'u1'), ('kind', 'u1'), ('pad', 'V3'), ('count', '<u4'), ('offset', '<u4')])
ATTRIBUTES = ('position', 'rotation', 'scale')
CONST, UNIFORM, SPARSE, EXPLICIT = range(4)
TANGENTS = 3
SMOOTH = 7


def _slopes(t, v):
    """Matches the writers: float32 keys, slope in double, rounded to float32."""
    t, v = t.astype(np.float64), v.astype(np.float64)
    return ((v[1:]-v[:-1])/(t[1:]-t[:-1])).astype(np.float32)


def _bits(values):
    return values.astype(np.float32, copy=False).view(np.uint32)


def _ordered(values):
    """The float32 values as integers one apart for neighbouring floats."""
    bits = values.view(np.int32).astype(np.int64)
    return np.where(bits < 0, -(bits & 0x7fffffff), bits)


def encode(efkey001, clip):
    """`clip` is the clip JSON (frame_rate, length and the curve table)."""
    need(efkey001[:8] == MAGIC1 and (len(efkey001)-8) % 28 == 0, 'not an EFKEY001 payload')
    keys = np.frombuffer(efkey001, KEY, offset=8)
    rate = np.float32(clip['frame_rate'])
    fr = float(rate)
    need(np.isfinite(rate) and rate > 0, 'invalid frame rate')
    need(not len(keys) or (np.all(keys['m'] == 0) and np.all(_bits(keys['wi']) == _bits(keys['wi'][:1]))
                            and np.all(_bits(keys['wo']) == _bits(keys['wo'][:1]))), 'keys carry weighted tangents')
    weights = (keys['wi'][0], keys['wo'][0]) if len(keys) else (np.float32(1/3), np.float32(1/3))
    rows, offset = [], 8
    for c in clip['curves']:
        count = c['count']
        need(c['stride'] == 28 and c['offset'] == offset and 0 < count <= len(keys)-(offset-8)//28, 'curve table does not tile the key payload in order')
        need(c['attribute'] in ATTRIBUTES and 0 <= c['node'] <= 0xffff and 0 <= c['component'] <= 3, 'curve target out of range')
        k = keys[(offset-8)//28:(offset-8)//28+count]
        offset += 28*count
        name = '%s/%s/%s' % (c['node'], c['attribute'], c['component'])
        t, v = k['t'], k['v']
        need(np.all(np.isfinite(t)) and np.all(np.isfinite(v)) and np.all(np.diff(t.astype(np.float64)) > 0)
              and not np.any(np.isnan(k['i'])) and not np.any(np.isnan(k['o'])), name+': malformed keys')
        frames = np.rint(t.astype(np.float64)*fr).astype(np.int64)
        on_grid = bool(frames[0] >= 0 and np.array_equal(_bits((frames/fr).astype(np.float32)), _bits(t)))
        if count > 1 and on_grid and frames[-1] <= 0xffff and _bits(k['i']).any() and np.array_equal(_bits(k['i']), _bits(k['o'])):
            rows.append((c, t, v, frames, on_grid, k['o'], True))
            continue
        need(_bits(k['i'][:1])[0] == 0 and _bits(k['o'][-1:])[0] == 0, name+': end tangents are not zero')
        tangents = None
        if count > 1:
            s = _slopes(t, v)
            exact = np.array_equal(_bits(s), _bits(k['i'][1:])) and np.array_equal(_bits(s), _bits(k['o'][:-1]))
            if not exact and np.array_equal(_bits(k['i'][1:]), _bits(k['o'][:-1])):
                tangents = k['o'][:-1]
            elif not exact:
                # In and out tangents differ per segment: only the recomputed slope fits, so accept it within 1 ulp.
                need(max(np.abs(_ordered(s)-_ordered(x)).max() for x in (k['i'][1:], k['o'][:-1])) <= 1,
                      name+': tangents are neither the linear slopes nor one per segment')
        rows.append((c, t, v, frames, on_grid, tangents, False))
    need(offset == len(efkey001), 'key payload has bytes outside the curve table')
    frame_count = max([int(f[-1])+1 for _, t, _, f, grid, _, _ in rows if grid and len(t) > 1], default=0)
    table, payload = [], []
    size = 0
    for c, t, v, frames, on_grid, tangents, smooth in rows:
        count = len(t)
        if smooth:
            kind, data = SPARSE, [frames.astype('<u2').tobytes(), v.tobytes()]
        elif count == 1 and _bits(t)[0] == 0:
            kind, data = CONST, [v.tobytes()]
        elif count > 1 and on_grid and count == frame_count and np.array_equal(frames, np.arange(count)):
            kind, data = UNIFORM, [v.tobytes()]
        elif count > 1 and on_grid and frames[-1] <= 0xffff:
            kind, data = SPARSE, [frames.astype('<u2').tobytes(), v.tobytes()]
        else:
            kind, data = EXPLICIT, [t.tobytes(), v.tobytes()]
        if tangents is not None:
            kind, data = SMOOTH if smooth else kind+TANGENTS, data+[tangents.tobytes()]
        table.append(ENTRY.pack(c['node'], ATTRIBUTES.index(c['attribute']), c['component'], kind, count, size))
        payload += data
        size += sum(len(d) for d in data)
    payload = b''.join(payload)
    return pack(frame_count, rate, np.float32(clip['length']), b''.join(table), payload, weights)


def pack(frame_count, rate, length, table, payload, weights=(1/3, 1/3)):
    """The EFKEY002 file of a packed curve table and its payload."""
    return HEADER.pack(MAGIC2, 0, frame_count, rate, length, len(table)//ENTRY.size, len(payload), *weights)+table+payload


def parts(efkey002):
    """(header fields, curve table, payload) of an EFKEY002 file."""
    need(len(efkey002) >= HEADER.size and efkey002[:8] == MAGIC2, 'not an EFKEY002 payload')
    header = HEADER.unpack_from(efkey002); _, codec, _, _, _, count, size, _, _ = header
    end = HEADER.size+ENTRY.size*count
    need(codec in (0, 1) and len(efkey002) >= end, 'invalid EFKEY002 header')
    payload = efkey002[end:]
    if codec:
        try: planes = zlib.decompressobj().decompress(payload, size+1)
        except zlib.error as error: raise ValueError('payload does not decode') from error
        words = len(planes)//4
        data = bytearray(len(planes))
        for j in range(4):data[j:4*words:4] = planes[j*words:(j+1)*words]
        data[4*words:] = planes[4*words:]
        payload = bytes(data)
    need(len(payload) == size, 'payload size disagrees with the header')
    return header, efkey002[HEADER.size:end], payload


def layouts(kind):
    """How each curve stores its times: CONST, UNIFORM, SPARSE or EXPLICIT."""
    return np.where(kind == SMOOTH, SPARSE, np.where(kind > EXPLICIT, kind-TANGENTS, kind))


def unpacked(raw):
    """Header, checked curve table, payload, and byte offsets of each curve's values and end."""
    header, table, payload = parts(raw); frame_count, count, raw_bytes = header[2], header[5], header[6]
    table = np.frombuffer(table, ENTRY_DTYPE)
    kind, n, offset = table['kind'].astype(np.int64), table['count'].astype(np.int64), table['offset'].astype(np.int64)
    layout = layouts(kind)
    tangents = offset+n*(4+2*np.maximum(layout-1, 0))
    size = tangents+np.where(kind == SMOOTH, 4*n, np.where(kind > EXPLICIT, 4*(n-1), 0))
    need(np.all((offset == np.concatenate([[0], size[:-1]])) & (kind <= SMOOTH) & (n > 0)
                 & ((kind != CONST) | (n == 1)) & ((layout != UNIFORM) | (n == frame_count)) & ((kind <= EXPLICIT) | (n > 1))),
          'invalid curve table entry')
    need((size[-1] if count else 0) == raw_bytes, 'payload has bytes outside the curve table')
    return header, table, payload, tangents-4*n, size


def floats(payload):
    """A float at each two-byte offset: sparse frame numbers can leave values between word boundaries."""
    return np.ndarray(max(0, len(payload)//2-1), '<f4', buffer=payload, strides=(2,))


def key_array(header, table, payload, values):
    """EFKEY001 keys of the selected rows of unpacked(), in row order."""
    rate = header[3]; kind, n = table['kind'], table['count'].astype(np.intp)
    first = np.cumsum(n)-n
    curve = np.repeat(np.arange(len(n)), n); k = np.arange(len(curve))-first[curve]
    words, data = np.frombuffer(payload, '<u2'), floats(payload)
    layout = layouts(kind)[curve]
    t = (k/rate).astype(np.float32)
    sparse, explicit = layout == SPARSE, layout == EXPLICIT
    at = table['offset'].astype(np.intp)//2
    t[sparse] = words[at[curve[sparse]]+k[sparse]]/rate
    t[explicit] = data[at[curve[explicit]]+2*k[explicit]]
    keys = np.zeros(len(k), KEY)
    keys['t'], keys['v'] = t, data[values[curve]//2+2*k]
    keys['wi'], keys['wo'] = header[7:]
    seg = np.flatnonzero(k < n[curve]-1)
    stored = kind[curve[seg]] > EXPLICIT
    t64, v64 = keys['t'].astype(float), keys['v'].astype(float)
    slope = ((v64[seg+1]-v64[seg])/(t64[seg+1]-t64[seg])).astype(np.float32)
    j = seg[stored]; c = curve[j]
    slope[stored] = data[values[c]//2+2*(n[c]+k[j])]
    keys['o'][seg], keys['i'][seg+1] = slope, slope
    j = np.flatnonzero(kind[curve] == SMOOTH); c = curve[j]
    keys['i'][j] = keys['o'][j] = data[values[c]//2+2*(n[c]+k[j])]
    return keys


def decode(efkey002, nodes=None):
    """Rebuild the EFKEY001 bytes the clip JSON's curve offsets refer to; with nodes, those of curve_table(…, nodes)."""
    header, table, payload, values, _ = unpacked(efkey002)
    if nodes is not None:
        kept = np.isin(table['node'], list(nodes)); table, values = table[kept], values[kept]
    return MAGIC1+key_array(header, table, payload, values).tobytes()


def curve_table(efkey002, wrap, nodes=None):
    """Describe decoded EFKEY001 curve offsets when the runtime clip stores its table in EFKEY002; with nodes (a set), of
    their curves alone."""
    need(efkey002[:8] == MAGIC2 and len(efkey002) >= HEADER.size, 'invalid EFKEY002 header')
    need(len(wrap) == 2, 'invalid EFKEY002 curve_wrap')
    count = HEADER.unpack_from(efkey002)[5]
    need(count <= (len(efkey002) - HEADER.size) // ENTRY.size, 'truncated EFKEY002 curve table')
    table = np.frombuffer(efkey002, ENTRY_DTYPE, count, HEADER.size)
    need(np.all((table['attribute'] < len(ATTRIBUTES)) & (table['component'] < np.where(table['attribute'] == 1, 4, 3))), 'invalid EFKEY002 channel')
    if nodes is not None: table = table[np.isin(table['node'], list(nodes))]
    curves, offset = [], 8
    for node, attribute, component, n in zip(*(table[key].tolist() for key in ('node', 'attribute', 'component', 'count'))):
        curves.append(dict(node=node, attribute=ATTRIBUTES[attribute], component=component,
                           offset=offset, count=n, stride=28, pre_wrap=wrap[0], post_wrap=wrap[1]))
        offset += 28*n
    return curves


def sample(keys, starts, counts, wraps, times):
    """ActorClip.evaluate of every curve, its counts keys from starts on in the EFKEY001 keys: (curves, times). wraps: the pre and
    the post modes, one of each or one per curve; 2 loops, 4 goes back and forth, every other mode holds the end keys."""
    starts, counts, each = np.asarray(starts, int), np.asarray(counts, int), np.asarray(times, float)
    values = np.repeat(keys['v'][starts].astype(float)[:, None], len(each), 1)  # a curve of one key holds it
    # Each curve has its own times. Locate its segments, then evaluate the curves together in bounded batches.
    moving = np.flatnonzero(counts > 1); stamps = keys['t'].astype(float)
    batch = max(1, 262144//max(1, len(each)))
    for start in range(0, len(moving), batch):
        curves = moving[start:start+batch]; first = starts[curves]; last = first+counts[curves]-1
        lo, hi = stamps[first, None], stamps[last, None]
        when = np.broadcast_to(each, (len(first), len(each)))
        for side, mode in zip((each < lo, each > hi), wraps):
            if np.isscalar(mode) and mode not in (2, 4):continue
            mode = np.broadcast_to(mode, len(counts))[curves, None]
            use = side & (hi > lo) & ((mode == 2) | (mode == 4))
            if use.any():
                period = np.where(hi > lo, hi-lo, 1)
                bounce = np.mod(each-lo, 2*period)
                when = np.where(use, lo+np.where(mode == 2, np.mod(each-lo, period), np.minimum(bounce, 2*period-bounce)), when)
        i = np.array([stamps[a:b+1].searchsorted(t, 'right') for a, b, t in zip(first.tolist(), last.tolist(), when)])
        i = np.clip(i-1, 0, (last-first-1)[:, None])+first[:, None]
        step = stamps[i+1]-stamps[i]; x = (when-stamps[i])/np.where(step > 0, step, 1)
        need(not keys['m'][i].any() and not keys['m'][i+1].any(), 'weighted_tangents')
        v0, v1, out, into = (keys[f][j].astype(float) for j, f in ((i, 'v'), (i+1, 'v'), (i, 'o'), (i+1, 'i')))
        m0, m1 = (np.where(np.isfinite(m), m, 0)*step for m in (out, into))
        value = (((2*v0-2*v1+m0+m1)*x+(-3*v0+3*v1-2*m0-m1))*x+m0)*x+v0
        # An infinite slope steps, as the player's ActorCurveMath: +inf holds the segment's first key, -inf its last.
        value = np.where((out == np.inf) | (into == np.inf), v0, value)
        value = np.where((out == -np.inf) | (into == -np.inf), v1, value)
        ends = keys['v'][last].astype(float)[:, None]
        values[curves] = np.where(when < lo, values[curves], np.where(when >= hi, ends, value))
    return values
