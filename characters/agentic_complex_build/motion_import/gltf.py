"""glTF 2.0 motion: GLB/JSON reading, accessors, animation sampling, forward kinematics, rotations and the humanoid take.

Node TRS are kept as the file has them: metres, Y up, quaternions (x, y, z, w).
"""
import base64
import json
from pathlib import Path
import struct
from urllib.parse import unquote, urlsplit

import numpy as np

from .humanoid_map import canonical_arrays, finger_arrays, map_skeleton
from .take import FPS, Expression, MotionTake, bad_source, frame_count

MAX_BYTES = 256 * 1024**2
MAX_SAMPLES = 4_000_000  # frames x nodes
COMPONENTS = {5120: ('i1', 127), 5121: ('u1', 255), 5122: ('<i2', 32767), 5123: ('<u2', 65535), 5126: ('<f4', None)}
WIDTHS = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}
PATHS = ('translation', 'rotation', 'scale', 'weights')


def _glb(data):
    """(JSON document, BIN chunk or None) of a GLB 2 file."""
    if len(data) < 20: raise bad_source('glb')
    _, version, length = struct.unpack_from('<4sII', data)
    if version != 2 or length > len(data): raise bad_source('glb')
    offset = 12; document = bin = None
    while offset + 8 <= length:
        size, kind = struct.unpack_from('<I4s', data, offset); chunk = data[offset + 8:offset + 8 + size]
        if document is None:
            if kind != b'JSON': raise bad_source('glb')
            document = chunk
        elif kind == b'BIN\0' and bin is None: bin = chunk
        offset += 8 + size
    if document is None: raise bad_source('glb')
    return document, bin


def _reject_constant(token):
    raise ValueError('non-finite JSON constant: ' + token)


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _buffer(base, buffer, index, bin, remaining):
    uri = buffer.get('uri')
    if uri is None:
        if index != 0 or bin is None: raise bad_source('buffer')
        return bin
    if not isinstance(uri, str): raise bad_source('buffer')
    if uri.startswith('data:'):
        header, _, payload = uri.partition(',')
        if not header.endswith(';base64'): raise bad_source('data_uri')
        if (len(payload) - 4) * 3 // 4 > remaining: raise bad_source('file_size')
        try: decoded = base64.b64decode(payload, validate=True)
        except ValueError: raise bad_source('data_uri') from None
        if len(decoded) > remaining: raise bad_source('file_size')
        return decoded
    name = unquote(uri)
    if urlsplit(uri).scheme or Path(name).is_absolute(): raise bad_source('external_uri')
    path = (base / name).resolve()
    if not path.is_relative_to(base.resolve()): raise bad_source('external_uri')
    size = path.stat().st_size
    if size > MAX_BYTES or size > remaining: raise bad_source('file_size')
    return path.read_bytes()


def read(path):
    path = Path(path)
    if path.stat().st_size > MAX_BYTES: raise bad_source('file_size')
    data = path.read_bytes()
    text, bin = _glb(data) if data[:4] == b'glTF' else (data, None)
    try: doc = json.loads(text, parse_constant=_reject_constant)
    except ValueError: raise bad_source('json') from None
    if not isinstance(doc, dict): raise bad_source('json')
    buffers = []
    total_bytes = 0
    for index, buffer in enumerate(doc.get('buffers', [])):
        if not isinstance(buffer, dict): raise bad_source('buffer')
        byte_length = buffer.get('byteLength')
        if not _is_int(byte_length) or byte_length < 0: raise bad_source('buffer')
        if total_bytes + byte_length > MAX_BYTES: raise bad_source('file_size')
        content = _buffer(path.parent, buffer, index, bin, MAX_BYTES - total_bytes)
        # A GLB BIN chunk may carry up to 3 bytes of padding past byteLength.
        if len(content) < byte_length: raise bad_source('buffer')
        used = byte_length if buffer.get('uri') is None else max(byte_length, len(content))
        total_bytes += used
        if total_bytes > MAX_BYTES: raise bad_source('file_size')
        buffers.append(bytes(content[:byte_length]))
    return {'json': doc, 'buffers': buffers, 'base': path.parent}


def packed(path, folder):
    """path when its buffers are all inside it, else a GLB of it in folder with every buffer in the BIN chunk: the library keeps
    one file of an import, which must bake again alone."""
    source = read(path); doc = source['json']
    if all(b.get('uri') is None or b['uri'].startswith('data:') for b in doc.get('buffers', [])): return Path(path)
    blob, offsets = bytearray(), []
    for content in source['buffers']: offsets.append(len(blob)); blob += content + bytes(-len(content) % 4)
    doc = dict(doc, buffers=[{'byteLength': len(blob)}],
               bufferViews=[dict(v, buffer=0, byteOffset=v.get('byteOffset', 0) + offsets[v['buffer']]) for v in doc.get('bufferViews', [])])
    text = json.dumps(doc, separators=(',', ':')).encode(); text += b' ' * (-len(text) % 4)
    out = Path(folder) / (Path(path).stem + '.glb')
    out.write_bytes(struct.pack('<4sII', b'glTF', 2, 28 + len(text) + len(blob)) + struct.pack('<I4s', len(text), b'JSON') + text
                    + struct.pack('<I4s', len(blob), b'BIN\0') + bytes(blob))
    return out


def accessor(doc, buffers, i):
    """(count,) for SCALAR, else (count, width), as float64; normalized integers per the glTF 2.0 formulas."""
    accessors = doc.get('accessors', [])
    if not _is_int(i) or not 0 <= i < len(accessors): raise bad_source('accessor')
    a = accessors[i]
    if not isinstance(a, dict): raise bad_source('accessor')
    if 'sparse' in a: raise bad_source('sparse_accessor')
    if a.get('componentType') not in COMPONENTS or a.get('type') not in WIDTHS: raise bad_source('accessor')
    dtype, scale = COMPONENTS[a['componentType']]; width = WIDTHS[a['type']]; count = a.get('count')
    if not _is_int(count) or count < 0: raise bad_source('accessor')
    if (scale is not None) != bool(a.get('normalized', False)): raise bad_source('accessor')
    item = np.dtype(dtype).itemsize
    if 'bufferView' not in a:
        if count * width * item > MAX_BYTES or count * width * 8 > MAX_BYTES: raise bad_source('accessor')
        values = np.zeros((count, width))
    else:
        views = doc.get('bufferViews', [])
        bv_index = a['bufferView']
        if not _is_int(bv_index) or not 0 <= bv_index < len(views): raise bad_source('accessor')
        view = views[bv_index]
        buf_index = view.get('buffer')
        if not _is_int(buf_index) or not 0 <= buf_index < len(buffers): raise bad_source('accessor')
        data = buffers[buf_index]
        start = view.get('byteOffset', 0); length = view.get('byteLength'); offset = a.get('byteOffset', 0)
        stride = view.get('byteStride', item * width)
        if any(not _is_int(x) or x < 0 for x in (start, length, offset, stride)): raise bad_source('accessor')
        if stride < item * width: raise bad_source('accessor')
        if start + length > len(data) or (count and offset + stride * (count - 1) + item * width > length):
            raise bad_source('accessor')
        if count * width * 8 > MAX_BYTES: raise bad_source('accessor')
        values = np.ndarray((count, width), dtype, memoryview(data)[start:start + length], offset,
                            (stride, item)).astype(float)
        if scale is not None: values = np.maximum(values / scale, -1.0)
    if not np.all(np.isfinite(values)): raise bad_source('accessor')
    return values[:, 0] if width == 1 else values


def _span(doc, animation):
    """(start, end) seconds over the animation's sampler inputs, from the min/max glTF requires on them."""
    inputs = [doc['accessors'][s['input']] for s in animation['samplers']]
    start = min((a['min'][0] for a in inputs), default=0.0)
    end = max((a['max'][0] for a in inputs), default=0.0)
    if not (np.isfinite(start) and np.isfinite(end)) or end < start: raise bad_source('sampler')
    return start, end


def animations(doc):
    out = []
    for index, animation in enumerate(doc.get('animations', [])):
        start, end = _span(doc, animation)
        out.append({'index': index, 'name': animation.get('name') or 'animation %d' % index, 'duration_s': end - start})
    return out


def _quat_matrix(q):
    """(..., 4) quaternions (x, y, z, w), not necessarily unit, to (..., 3, 3)."""
    if not np.all(np.isfinite(q)): raise bad_source('rotation')
    norm = np.linalg.norm(q, axis=-1, keepdims=True)
    if np.any(norm <= 1e-12): raise bad_source('rotation')
    q = q / norm; x, y, z, w = np.moveaxis(q, -1, 0)
    return np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
                     2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
                     2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)], -1).reshape(q.shape[:-1] + (3, 3))


def _matrix_quat(R):
    trace = np.trace(R)
    if trace > 0:
        s = 2 * np.sqrt(trace + 1)
        if not np.isfinite(s) or s <= 1e-12: raise bad_source('node_transform')
        return np.array([R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1], s * s / 4]) / s
    i = int(np.argmax(np.diag(R))); j, k = (i + 1) % 3, (i + 2) % 3
    rad = 1 + R[i, i] - R[j, j] - R[k, k]
    if not np.isfinite(rad) or rad <= 0: raise bad_source('node_transform')
    s = 2 * np.sqrt(rad); q = np.zeros(4)
    if s <= 1e-12: raise bad_source('node_transform')
    q[i] = s / 4; q[j] = (R[j, i] + R[i, j]) / s; q[k] = (R[k, i] + R[i, k]) / s; q[3] = (R[k, j] - R[j, k]) / s
    return q


def _rest(node):
    """The node's default (translation, rotation, scale); a matrix is split with a mirror put on the X scale."""
    if 'matrix' in node:
        M = np.asarray(node['matrix'], float)
        if M.size != 16 or not np.all(np.isfinite(M)): raise bad_source('node_transform')
        M = M.reshape(4, 4).T  # column-major in the file
        scale = np.linalg.norm(M[:3, :3], axis=0)
        if np.any(scale <= 1e-12): raise bad_source('node_transform')
        R = M[:3, :3] / scale
        if np.linalg.det(R) < 0: scale[0] = -scale[0]; R[:, 0] = -R[:, 0]
        return M[:3, 3], _matrix_quat(R), scale
    t = np.asarray(node.get('translation', (0, 0, 0)), float)
    r = np.asarray(node.get('rotation', (0, 0, 0, 1)), float)
    s = np.asarray(node.get('scale', (1, 1, 1)), float)
    if (t.shape != (3,) or r.shape != (4,) or s.shape != (3,)
            or not (np.all(np.isfinite(t)) and np.all(np.isfinite(r)) and np.all(np.isfinite(s)))
            or np.linalg.norm(r) <= 1e-12):
        raise bad_source('node_transform')
    return t, r, s


def _slerp(a, b, s):
    """The glTF 2.0 spherical linear interpolation, taking the shorter arc."""
    if not (np.all(np.isfinite(a)) and np.all(np.isfinite(b))): raise bad_source('rotation')
    na = np.linalg.norm(a, axis=-1, keepdims=True)
    nb = np.linalg.norm(b, axis=-1, keepdims=True)
    if np.any(na <= 1e-12) or np.any(nb <= 1e-12): raise bad_source('rotation')
    a, b = a / na, b / nb
    d = np.sum(a * b, -1, keepdims=True); b = np.where(d < 0, -b, b); d = np.abs(d)
    angle = np.arccos(np.clip(d, -1, 1)); sin = np.sin(angle); near = sin < 1e-9
    safe = np.where(near, 1, sin)
    wa = np.where(near, 1 - s, np.sin((1 - s) * angle) / safe); wb = np.where(near, s, np.sin(s * angle) / safe)
    out = wa * a + wb * b
    norm = np.linalg.norm(out, axis=-1, keepdims=True)
    if np.any(norm <= 1e-12): raise bad_source('rotation')
    return out / norm


def _interpolate(keys, values, times, mode, rotation):
    """values: (K, width), or (K, 3, width) for CUBICSPLINE as (in-tangent, value, out-tangent); clamped outside the keys."""
    count = len(keys)
    if mode == 'STEP' or count == 1:
        index = np.clip(np.searchsorted(keys, times, side='right') - 1, 0, count - 1)
        out = (values[:, 1] if mode == 'CUBICSPLINE' else values)[index]
        if rotation:
            norm = np.linalg.norm(out, axis=-1, keepdims=True)
            if np.any(norm <= 1e-12): raise bad_source('rotation')
            return out / norm
        return out
    k = np.clip(np.searchsorted(keys, times, side='right') - 1, 0, count - 2)
    step = keys[k + 1] - keys[k]; s = np.clip((times - keys[k]) / step, 0, 1)[:, None]
    if mode == 'LINEAR':
        a, b = values[k], values[k + 1]
        return _slerp(a, b, s) if rotation else a + s * (b - a)
    s2, s3 = s * s, s * s * s; step = step[:, None]
    out = ((2 * s3 - 3 * s2 + 1) * values[k, 1] + step * (s3 - 2 * s2 + s) * values[k, 2]
           + (3 * s2 - 2 * s3) * values[k + 1, 1] + step * (s3 - s2) * values[k + 1, 0])
    if rotation:
        norm = np.linalg.norm(out, axis=-1, keepdims=True)
        if np.any(norm <= 1e-12): raise bad_source('rotation')
        return out / norm
    return out


def sample(doc, buffers, anim_index, fps=FPS):
    """Every node's TRS at fps from the animation's first key to its last; unanimated channels hold the node default."""
    animation = doc['animations'][anim_index]; nodes = doc.get('nodes', [])
    start, end = _span(doc, animation); F = frame_count(end - start, fps)
    if F * max(len(nodes), 1) > MAX_SAMPLES: raise bad_source('too_many_samples')
    times = start + np.arange(F) / fps; times[-1] = end
    trs = {k: dict(zip(('translation', 'rotation', 'scale'), (np.tile(v, (F, 1)) for v in _rest(node))))
           for k, node in enumerate(nodes)}
    weights = {}
    for channel in animation['channels']:
        target = channel['target']; node = target.get('node'); path = target.get('path')
        if node is None or path not in PATHS: continue
        if not _is_int(node) or not 0 <= node < len(nodes): raise bad_source('sampler')
        sampler = animation['samplers'][channel['sampler']]; mode = sampler.get('interpolation', 'LINEAR')
        if mode not in ('STEP', 'LINEAR', 'CUBICSPLINE'): raise bad_source('sampler')
        keys = accessor(doc, buffers, sampler['input']); values = accessor(doc, buffers, sampler['output'])
        parts = 3 if mode == 'CUBICSPLINE' else 1
        if (keys.ndim != 1 or not len(keys) or not np.all(np.isfinite(keys))
                or np.any(np.diff(keys) <= 0) or not np.all(np.isfinite(values))
                or values.size % (len(keys) * parts)):
            raise bad_source('sampler')
        width = values.size // (len(keys) * parts)
        if path != 'weights' and width != (4 if path == 'rotation' else 3): raise bad_source('sampler')
        values = values.reshape((len(keys), 3, width) if parts == 3 else (len(keys), width))
        value = _interpolate(keys, values, times, mode, path == 'rotation')
        if path == 'weights': weights[node] = value
        else: trs[node][path] = value
    return {'times': times, 'trs': trs, 'weights': weights}


def parents(doc):
    """Each node's parent, or -1; the roots must reach every node once, so the hierarchy is a forest without cycles."""
    nodes = doc.get('nodes', []); parent = [-1] * len(nodes)
    for p, node in enumerate(nodes):
        for child in node.get('children', []):
            if not _is_int(child) or not 0 <= child < len(nodes) or child == p or parent[child] != -1:
                raise bad_source('hierarchy')
            parent[child] = p
    if len(_order(nodes, parent)) != len(nodes): raise bad_source('hierarchy')
    return parent


def _order(nodes, parent):
    """The nodes the roots reach, each after its parent."""
    order = [k for k in range(len(nodes)) if parent[k] < 0]
    for k in order: order.extend(nodes[k].get('children', []))
    return order


def world(doc, trs, frames):
    """(frames, N, 4, 4) world matrices with scale; trs values broadcast to frames, missing nodes take their default."""
    nodes = doc.get('nodes', []); parent = parents(doc); order = _order(nodes, parent)
    G = np.zeros((frames, len(nodes), 4, 4))
    for k in order:
        t, q, s = (trs[k][p] for p in ('translation', 'rotation', 'scale')) if k in trs else _rest(nodes[k])
        local = np.zeros((frames, 4, 4))
        local[:, :3, :3] = _quat_matrix(np.broadcast_to(q, (frames, 4))) * np.broadcast_to(s, (frames, 3))[:, None, :]
        local[:, :3, 3] = np.broadcast_to(t, (frames, 3)); local[:, 3, 3] = 1
        G[:, k] = G[:, parent[k]] @ local if parent[k] >= 0 else local
    return G


def rotations(G):
    """The rotation of each G[..., :3, :3] with scale and shear taken out (polar decomposition)."""
    M = G[..., :3, :3]
    if np.any(np.linalg.det(M) < 0): raise bad_source('mirrored_node')
    U, _, Vt = np.linalg.svd(M)
    return U @ Vt


def open_take(path, take):
    """(document, the take sampled at FPS, number of takes)."""
    source = read(path); doc = source['json']; takes = len(doc.get('animations', []))
    if not takes: raise ValueError('no_animation')
    if not 0 <= take < takes: raise bad_source('take')
    return doc, sample(doc, source['buffers'], take), takes


def neutral_first(doc, trs, frames, nodes):
    """World positions with scale (frames + 1, n, 3) and global rotations relative to the neutral pose (frames + 1, n, 3, 3)
    of the given nodes; frame 0 is the neutral pose, every node at its default TRS."""
    rest = world(doc, {}, 1)[:, nodes]; G = np.concatenate([rest, world(doc, trs, frames)[:, nodes]])
    return G[..., :3, 3], rotations(G) @ np.swapaxes(rotations(rest), -1, -2)


def load(path, take=0, options=None):
    """The take on the canonical joints, its nodes mapped by name; morph weights become expressions."""
    doc, s, takes = open_take(path, take); nodes = doc.get('nodes', [])
    names = [node.get('name') or 'node %d' % k for k, node in enumerate(nodes)]
    mapping, chain, unmapped = map_skeleton(names, parents(doc), (options or {}).get('bone_map'))
    used = sorted(set(mapping.values()) | set(chain)); column = {k: c for c, k in enumerate(used)}
    xyz, R = neutral_first(doc, s['trs'], len(s['times']), used)
    columns = {name: column[k] for name, k in mapping.items()}; fingers = finger_arrays(columns, xyz, R)
    xyz, R, warnings = canonical_arrays(columns, [column[k] for k in chain], xyz, R)
    expressions = []
    for node, values in s['weights'].items():
        mesh = nodes[node].get('mesh')
        targets = doc['meshes'][mesh].get('extras', {}).get('targetNames', []) if mesh is not None else []
        for i in range(values.shape[1]):
            expressions.append(Expression('%s#%s' % (names[node], targets[i] if i < len(targets) else i), values[:, i]))
    warnings += (['unmapped_bones'] if unmapped else []) + (['expressions_not_applied'] if expressions else [])
    return MotionTake(format='gltf', source_name=Path(path).name, frame_rate=float(FPS),
                      neutral=xyz[0], xyz=xyz[1:], R=R[1:], take=take, takes=takes, source_frames=len(s['times']),
                      fingers=fingers, expressions=tuple(expressions), unmapped=unmapped, warnings=warnings + ['fingers_rest'])


def probe(path, take=0):
    doc = read(path)['json']; takes = animations(doc)
    if not takes: raise ValueError('no_animation')
    if not 0 <= take < len(takes): raise bad_source('take')
    for entry in takes:
        entry.update(frames=frame_count(entry['duration_s']), frame_rate=float(FPS))
    has_face = any(c['target'].get('path') == 'weights' for c in doc['animations'][take]['channels'])
    return {'takes': takes, 'has_face': has_face, 'has_camera': False, 'warnings': []}
