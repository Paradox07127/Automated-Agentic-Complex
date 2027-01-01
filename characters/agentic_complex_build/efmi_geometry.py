"""One EFMI component's buffers as its cloned mesh's channels; a failure is ValueError('<reason code>:<detail>')."""
import copy
from dataclasses import dataclass, field

import numpy as np

from . import mesh_codec
from .outfit_compose import GeometryReplacement, SegmentGroup

MAX_VERTICES = 2_000_000
MAX_INDICES = 8_000_000
# Format -> (numpy type, components).
FORMATS = {'R32G32B32_FLOAT': ('f', 3), 'R32G32_FLOAT': ('f', 2), 'R32G32B32A32_FLOAT': ('f', 4), 'R32_UINT': ('I', 1),
           'R32G32B32A32_UINT': ('I', 4), 'R16G16B16A16_UNORM': ('H', 4), 'R16G16B16A16_UINT': ('H', 4), 'R8G8B8A8_UINT': ('B', 4)}
SEMANTICS = {'POSITION0': ('R32G32B32_FLOAT',), 'ENCODEDDATA0': ('R32_UINT',), 'TEXCOORD0': ('R32G32_FLOAT',), 'TEXCOORD1': ('R32G32_FLOAT',),
             'BLENDWEIGHTS0': ('R16G16B16A16_UNORM', 'R32G32B32A32_FLOAT'),
             'BLENDINDICES0': ('R16G16B16A16_UINT', 'R8G8B8A8_UINT', 'R32G32B32A32_UINT')}
INDEX_FORMATS = {'R16_UINT': 2, 'R32_UINT': 4}
WRITTEN = {0: ('R32G32B32_SFLOAT', 12), 1: ('R32_SFLOAT', 4), 4: ('R32G32_SFLOAT', 8), 5: ('R32G32_SFLOAT', 8), 6: ('R32G32_SFLOAT', 8),
           12: ('R32G32B32A32_SFLOAT', 16), 13: ('R32G32B32A32_UINT', 16)}
FLOAT_TBN = ('R32G32B32_SFLOAT', 12)
# The octahedral normal fields of a packed ch1 word; exporters keep them and re-encode the tangent above.
NORMAL_BITS = (1 << 20)-1
# Exporters round UV0 of a kept vertex by up to 3e-8; a texel of an 8192 texture is 1.2e-4.
UV_TOLERANCE = 1e-6
WEIGHT_TOLERANCE = 1/65535


def crc_table():
    table = []
    for i in range(256):
        c = i
        for _ in range(8):c = (c >> 1) ^ (0x82F63B78 if c & 1 else 0)
        table.append(c)
    return table


CRC32C_TABLE = crc_table()
# Slicing-by-4 folded into two 16-bit tables: one step takes a little-endian word into the register.
_T = [np.array(CRC32C_TABLE, np.uint32)]
for _ in range(3):_T.append((_T[-1] >> 8) ^ _T[0][_T[-1] & 0xFF])
_X = np.arange(1 << 16, dtype=np.uint32)
CRC32C_LO, CRC32C_HI = _T[3][_X & 0xFF] ^ _T[2][_X >> 8], _T[1][_X & 0xFF] ^ _T[0][_X >> 8]
del _T, _X
CRC32C_LANES, CRC32C_LANE_MIN = 1024, 64


def gf2_apply(cols, x):
    out, i = 0, 0
    while x:
        if x & 1:out ^= cols[i]
        x >>= 1; i += 1
    return out


def zero_bytes(n):
    """The linear map of the CRC register over n zero bytes, as the images of its 32 bits."""
    step, out = [CRC32C_TABLE[(1 << i) & 0xFF] ^ ((1 << i) >> 8) for i in range(32)], [1 << i for i in range(32)]
    while n:
        if n & 1:out = [gf2_apply(step, c) for c in out]
        n >>= 1
        if n:step = [gf2_apply(step, c) for c in step]
    return out


def crc32c_lanes(data, crc):
    """(register, the bytes left): over A then B the register is zero_bytes(len B)(register over A) ^ (register over B from 0),
    so the lanes run at once and are joined in pairs."""
    m = len(data)//CRC32C_LANES//4
    s = np.zeros(CRC32C_LANES, np.uint32); s[0] = crc
    words = np.frombuffer(data, '<u4', CRC32C_LANES*m).reshape(CRC32C_LANES, m)
    for j in range(m):
        s ^= words[:, j]; s = CRC32C_LO[s & 0xFFFF] ^ CRC32C_HI[s >> 16]
    bits = (np.arange(256)[:, None] >> np.arange(8) & 1).astype(bool)
    shift = zero_bytes(4*m)
    while len(s) > 1:
        t = np.bitwise_xor.reduce(np.where(bits, np.array(shift, np.uint32).reshape(4, 1, 8), np.uint32(0)), axis=2)
        a = s[0::2]
        s = t[0][a & 0xFF] ^ t[1][a >> 8 & 0xFF] ^ t[2][a >> 16 & 0xFF] ^ t[3][a >> 24] ^ s[1::2]
        shift = [gf2_apply(shift, c) for c in shift]
    return int(s[0]), data[CRC32C_LANES*m*4:]


def crc32c(data, crc=0):
    """CRC-32C (Castagnoli) continued from `crc`; with seed 0, XXMI's region hash of a submesh's index bytes."""
    crc ^= 0xFFFFFFFF
    if len(data) >= CRC32C_LANES*CRC32C_LANE_MIN:crc, data = crc32c_lanes(data, crc)
    for b in data:crc = CRC32C_TABLE[(crc ^ b) & 0xFF] ^ (crc >> 8)
    return crc ^ 0xFFFFFFFF


@dataclass
class GeometryResult:
    replacement: GeometryReplacement
    # ps-tN slot -> mod texture file of each of replacement.groups, whose own textures stay empty.
    group_textures: list[dict[str, str]]
    warnings: list[str] = field(default_factory=list)
    group_states: list = field(default_factory=list)


@dataclass
class Parts:
    mesh: str
    submesh: str | None
    vertex_count: int
    # Each by semantic: (numpy array of its interleaved components, format); an EFF mesh's OUTLINE0 is the template's ch6 f32×2.
    elements: dict
    color: bool
    groups: list
    # source_channel -> the template attribute; then the template's positions and UV0 (None unless f32×2).
    template: dict
    template_positions: np.ndarray
    template_uvs: np.ndarray | None
    outline: bool
    unmodified: bool
    warnings: list
    states: list = field(default_factory=list)


def written(template, c):return c in template and (template[c]['format'], template[c]['stride']) == WRITTEN[c]


def element(raw, stride, offset, fmt, resource):
    if fmt not in FORMATS:raise ValueError('unsupported_geometry:buffer_layout:'+resource)
    code, width = FORMATS[fmt]
    size = np.dtype(code).itemsize
    if stride % size or offset % size or offset+size*width > stride:raise ValueError('unsupported_geometry:buffer_layout:'+resource)
    return np.frombuffer(raw, code).reshape(-1, stride//size)[:, offset//size:offset//size+width].ravel()


def stream_file(mod, component, stream, warnings):
    """The file `stream` draws: its own, or for a shader's RW output the base file of a known zero morph."""
    if not stream.rw:
        if stream.file is None:raise ValueError('unsupported_geometry:buffer_layout:'+stream.resource)
        return stream.file
    output = 'unsupported_geometry:custom_shader_output:'+stream.resource
    base = stream.base_file
    if base is None:raise ValueError(output)
    writers = (component.deform or {}).get('writers', [])
    if component.shape_keys:
        if any(v != 0 for v in component.shape_keys.values()):raise ValueError(f'unsupported_geometry:shapekey_default:{component.id}')
        warnings.append('shapekey_ignored')
    if writers:
        strides = {int(s.get('stride') or 0) for s in mod.sections if s.get('filename') == base and s.name.lower().startswith('resource')}
        if strides != {stream.stride} or any(mod.custom_shaders.get(w) != 'geometry' for w in writers):raise ValueError(output)
        warnings.append('morph_ignored')
    elif not component.shape_keys:raise ValueError(output)
    return base


def read_streams(mod, component, warnings):
    """(semantic -> (components, format), vertex count of each stream, whether COLOR0 came)."""
    if component.mixed_buffers:raise ValueError('unsupported_geometry:mixed_buffers:'+component.section)
    streams = {s.slot: s for s in component.streams}
    found, counts, color = {}, [], False
    for slot in ('vb0', 'vb1', 'vb2'):
        s = streams.get(slot)
        if s is None:continue
        name = stream_file(mod, component, s, warnings)
        if not s.layout or s.stride <= 0 or name not in mod.files:raise ValueError('unsupported_geometry:buffer_layout:'+s.resource)
        size = mod.files[name].stat().st_size
        if size % s.stride:raise ValueError('geometry_invalid:buffer_size:'+s.resource)
        if size//s.stride > MAX_VERTICES:raise ValueError(f'geometry_too_large:{component.id}')
        raw = mod.files[name].read_bytes()
        counts.append(len(raw)//s.stride)
        for semantic, fmt, offset in s.layout:
            color |= semantic == 'COLOR0'
            if semantic not in SEMANTICS or semantic in found:continue
            if fmt not in SEMANTICS[semantic]:raise ValueError('unsupported_geometry:buffer_layout:'+s.resource)
            found[semantic] = (element(raw, s.stride, offset, fmt, s.resource), fmt)
    if 'POSITION0' not in found:raise ValueError('unsupported_geometry:buffer_layout:'+component.section)
    return found, counts, color


def covered(ranges, first, count):
    end = first
    for a, n in sorted(ranges):
        if a > end:break
        end = max(end, a+n)
        if end >= first+count:return True
    return count == 0


def slot_files(textures):
    out = {}
    for slot, candidates in textures.items():
        files = {f for f, _ in candidates if f is not None}
        if len(files) == 1:out[slot] = files.pop()
    return out


def kept_segments(mod, component):
    """The segments that draw geometry: an effect shader's draw only where no plain draw covers its range (a redraw)."""
    real = [s for s in component.segments if s.first is not None and s.count is not None]
    plain = [(s.first, s.count) for s in real if s.custom_shader is None]
    return [s for s in real if s.custom_shader is None or
            (mod.custom_shaders.get(s.custom_shader) == 'pixel_effect' and not covered(plain, s.first, s.count))]


def grouped(segments):
    out = {}
    for s in segments:out.setdefault((tuple(sorted(s.textures.items())), s.condition, s.split), []).append(s)
    return list(out.values())


def index_groups(mod, component, vertex_count):
    """((u32 indices, slot -> file) of each group, the indices all of them draw, the Segment.state of each group)."""
    ib = component.ib
    if not ib or not ib.get('file') or ib.get('format') not in INDEX_FORMATS or ib['file'] not in mod.files:
        raise ValueError('unsupported_geometry:buffer_layout:'+component.section)
    raw = mod.files[ib['file']].read_bytes(); width = INDEX_FORMATS[ib['format']]
    if len(raw) % width:raise ValueError('geometry_invalid:buffer_size:'+component.section)
    if len(raw)//width > MAX_INDICES:raise ValueError(f'geometry_too_large:{component.id}')
    indices = mesh_codec.widen_indices(raw, width)
    keep = kept_segments(mod, component)
    if not keep:raise ValueError('unsupported_geometry:no_draw:'+component.section)
    # Each group joins a part of these draws, so their sum bounds every list below; a negative count cannot offset it.
    if sum(abs(s.count) for s in keep) > MAX_INDICES:raise ValueError(f'geometry_too_large:{component.id}')
    try:drawn = mesh_codec.concat_ranges(indices, [(s.first, s.count, s.base) for s in keep], vertex_count)
    except ValueError:raise ValueError('geometry_invalid:index_range:'+component.section) from None
    groups, lists, seen = grouped(keep), [], set()
    for segments in groups:
        part = mesh_codec.concat_ranges(indices, [(s.first, s.count, s.base) for s in segments], vertex_count)
        # An index buffer of equal bytes would be one draw: a group of the same triangles starts one more of them at its next corner.
        if len(part) % 3 == 0 and part.tobytes() in seen:
            triangles = part.reshape(-1, 3)
            turn = np.flatnonzero((triangles != triangles[:, :1]).any(1))
            for i in range(len(lists) if len(turn) else 0):
                triangles[turn[i % len(turn)]] = np.roll(triangles[turn[i % len(turn)]], -1)
                if part.tobytes() not in seen:break
        seen.add(part.tobytes()); lists.append(part)
    return [(part, slot_files(segments[0].textures)) for part, segments in zip(lists, groups)], drawn, [segments[0].state for segments in groups]


def template_submesh(component, draws, read_blob):
    blocks = {d['indices']['file']: d for d in draws}
    if len(blocks) == 1:return None, next(iter(blocks.values()))
    hits = {block: d for block, d in blocks.items() if d['index_count'] == component.index_count}
    if len(hits) > 1:
        hits = {block: d for block, d in hits.items() if '%08x' % crc32c(read_blob(d['indices'])) == component.hash}
    if len(hits) != 1:raise ValueError('unsupported_geometry:submesh:'+component.section)
    return next(iter(hits.items()))


def template_of(mesh, draws, read_blob):
    """(source channel -> attribute, positions, UV0 or None, whether the outline pass draws it) of the template `mesh` of `draws`."""
    template = {}
    for d in draws:
        for a in d['attributes']:template.setdefault(a['source_channel'], a)
    if not written(template, 0):raise ValueError(f'channel_unresolved:{mesh}:0')
    return (template, np.frombuffer(read_blob(template[0]), np.float32), np.frombuffer(read_blob(template[4]), np.float32) if written(template, 4) else None,
            any(d['pass_name'] == 'CharacterOutline' for d in draws))


def same_uvs(a, b):return len(a) == len(b) and bool(np.all(np.abs(a-b) <= UV_TOLERANCE))


def read_component(mod, component, mesh, source, read_blob):
    warnings = []
    draws = [d for d in source['draws'] if d['mesh'] == mesh]
    submesh, hit = template_submesh(component, draws, read_blob)
    template, t_positions, t_uvs, outline = template_of(mesh, draws, read_blob)
    found, counts, color = read_streams(mod, component, warnings)
    # Streams may differ in length when the draws index only the vertices the shortest one holds; the rest is never fetched.
    n = min(counts)
    try:groups, drawn, states = index_groups(mod, component, n)
    except ValueError as e:
        if len(set(counts)) > 1 and str(e).startswith('geometry_invalid:index_range:'):
            raise ValueError('geometry_invalid:stream_count:'+component.section) from None
        raise
    if len(set(counts)) > 1:found = {k: (a[:n*FORMATS[fmt][1]], fmt) for k, (a, fmt) in found.items()}
    writers = set((component.deform or {}).get('writers', ()))
    if component.deform and not component.deform['active'] and any(mod.custom_shaders.get(w) == 'geometry' for w in writers):
        warnings.append('morph_ignored')
    swings = mod.hung and [*mod.custom_shaders.values()].count('compute') == 1
    for name, kind, ran in component.custom_shaders:
        # The one that makes the hung bones is stood in for.
        if swings and kind == 'compute':continue
        # A shader whose state a group is drawn under is the import's to approximate.
        if ran and kind != 'state' and name not in writers and name not in states:warnings.append('custom_shader_ignored:'+name)
    uvs = found.get('TEXCOORD0', (None,))[0]
    unmodified = (np.array_equal(found['POSITION0'][0], t_positions) and (uvs is None or t_uvs is None or same_uvs(uvs, t_uvs)) and
                  np.array_equal(drawn, mesh_codec.widen_indices(read_blob(hit['indices']), hit['index_component_bytes'])))
    return Parts(mesh, submesh, n, found, color, groups, template, t_positions, t_uvs, outline, unmodified, warnings, states)


def match(parts, template_words):
    """The template vertex with the same POSITION and UV0 of each mod vertex, or -1; of several, such as the two sides of a
    double-sided shell, the one with the mod's packed normal bits."""
    if parts.unmodified:return [*range(parts.vertex_count)]
    uvs = parts.elements.get('TEXCOORD0', (None,))[0]
    if uvs is None or parts.template_uvs is None:return [-1]*parts.vertex_count
    uvs, p, tu = uvs.tolist(), parts.template_positions.tolist(), parts.template_uvs.tolist()
    table = {}
    for i, key in enumerate(zip(p[0::3], p[1::3], p[2::3])):table.setdefault(key, []).append(i)
    words = parts.elements.get('ENCODEDDATA0', (None,))[0]
    p = parts.elements['POSITION0'][0].tolist()
    out = []
    for k, key in enumerate(zip(p[0::3], p[1::3], p[2::3])):
        u, v = uvs[2*k], uvs[2*k+1]
        hits = [i for i in table.get(key, ()) if abs(tu[2*i]-u) <= UV_TOLERANCE and abs(tu[2*i+1]-v) <= UV_TOLERANCE]
        if not hits:out.append(-1)
        elif len(hits) == 1 or words is None or template_words is None:out.append(hits[0])
        else:out.append(next((i for i in hits if (template_words[i] ^ words[k]) & NORMAL_BITS == 0), hits[0]))
    return out


def made_bones(mod, ids):
    """Those of the merged-skeleton `ids` that no component has, which a compute shader of the mod makes."""
    if not mod.merged_skeleton or mod.bones_count is None or 'compute' not in mod.custom_shaders.values():return set()
    own = [(o, o+c) for o, c in mod.skeleton.values() if o is not None and c is not None]
    return {g for g in np.unique(ids).tolist() if g < mod.bones_count and not any(a <= g < b for a, b in own)}


def skinned_vertices(elements):
    """(positions, bone ids, weights summing to 1), a row a vertex; None for ids of a mesh's own bones."""
    ids, fmt = elements.get('BLENDINDICES0', (None, None))
    if ids is None or fmt == 'R8G8B8A8_UINT':return None
    # Without weights the first bone holds a vertex alone, as in skin.
    weights = mesh_codec.normalize_weights(elements['BLENDWEIGHTS0'][0])[0] if 'BLENDWEIGHTS0' in elements else np.tile(np.float32([1, 0, 0, 0]), len(ids)//4)
    points, ids, weights = elements['POSITION0'][0].reshape(-1, 3), ids.reshape(-1, 4), weights.reshape(-1, 4); n = min(map(len, (points, ids, weights)))
    # An exporter may leave any number in a place without weight.
    return points[:n], np.where(weights[:n] > 0, ids[:n], 0), weights[:n]


def own_meshes(mod, components):
    """Component id -> skinned_vertices of it."""
    out = {}
    for cid, component in components.items():
        try:found = skinned_vertices(read_streams(mod, component, [])[0])
        # One the import cannot read lends no bones.
        except ValueError:continue
        if found:out[cid] = found
    return out


def followed_bones(mod, rows, wanted):
    """Each id of `wanted` -> {bone: share}: the two bones that hold most of the meshes `rows` nearest its vertices."""
    points, ids, weights = (np.concatenate(column) for column in zip(*rows))
    own = np.isin(ids, list(made_bones(mod, ids[weights > 0]))) & (weights > 0)
    body, held = ~own.any(1), np.where(own, 0, weights)
    # A mod of the skirt alone has the body's bones only where the skirt joins it.
    if not body.any():body = held.any(1)
    if not body.any():return {}
    points = points.astype(np.float64); body_points, body_ids, body_weights = points[body], ids[body], held[body]
    squares, out = (body_points**2).sum(1), {}
    for g in sorted(wanted):
        share = np.where(ids == g, weights, 0).sum(1); at = np.flatnonzero(share)
        near = np.concatenate([(squares-2*points[part]@body_points.T).argmin(1) for part in np.array_split(at, len(at)*len(squares)//2**24+1)])
        held = np.bincount(body_ids[near].ravel(), (body_weights[near]*share[at, None]).ravel())
        top = held.argsort()[::-1][:2]; top = top[held[top] > 0]
        out[g] = dict(zip(top.tolist(), (held[top]/held[top].sum()).tolist()))
    return out


def follow_body(parts, mod):
    """Give each vertex of `parts` the bones that stand in for those a shader makes and none is hung for: no shader of a mod runs here."""
    found = skinned_vertices(parts.elements)
    if found is None:return
    _, ids, weights = found
    made = made_bones(mod, ids[weights > 0])-set(mod.hung)
    if not made:return
    worn = [*mod.worn.values()]
    # Another value of a switch can draw a mesh with bones that none of the shown ones has.
    if not made <= {g for _, i, w in worn for g in np.unique(i[w > 0]).tolist()}:worn.append(found)
    bones = followed_bones(mod, worn, made)
    rows = np.flatnonzero((np.isin(ids, list(made)) & (weights > 0)).any(1))
    ids, weights = ids.copy(), weights.copy()
    for i in rows:
        held = {}
        for b, w in zip(ids[i].tolist(), weights[i].tolist()):
            for to, share in bones.get(b, {b: 1.0}).items() if w else ():held[to] = held.get(to, 0)+w*share
        top = sorted(held.items(), key=lambda x: -x[1])[:4]+[(0, 0.0)]*4
        ids[i], weights[i] = [b for b, _ in top[:4]], [w for _, w in top[:4]]
    weights /= weights.sum(1, keepdims=True)
    parts.elements.update(BLENDINDICES0=(ids.ravel(), parts.elements['BLENDINDICES0'][1]), BLENDWEIGHTS0=(weights.ravel(), 'R32G32B32A32_FLOAT'))


def component_bones(parts, mod, component, palette, mesh_of_component):
    """The palette bone record of a BLENDINDICES id: a merged-skeleton id through the offset table, else one of this mesh."""
    id_format = parts.elements.get('BLENDINDICES0', (None, None))[1]
    entries = {m['mesh']: m for m in palette['meshes']}
    merged = mod.merged_skeleton and id_format != 'R8G8B8A8_UINT'
    table = sorted((o, c, k) for k, (o, c) in mod.skeleton.items() if o is not None and c is not None)
    def bone(g):
        if merged and g in mod.hung:return mod.hung[g]
        unresolved = f'unsupported_geometry:bone_unresolved:{component.id}:{g}'
        if merged:
            if mod.bones_count is not None and g >= mod.bones_count:raise ValueError(unresolved)
            hits = [(k, g-o) for o, c, k in table if o <= g < o+c]
            if made_bones(mod, [g]):
                raise ValueError(f'unsupported_geometry:virtual_bones:{component.id}:{g}')
            if len(hits) != 1:raise ValueError(unresolved)
            [(k, l)] = hits
            mesh, order = mesh_of_component[k] if isinstance(mesh_of_component.get(k), tuple) else (mesh_of_component.get(k), None)
            bones = entries[mesh]['bones'] if mesh in entries else []
            if order is not None:
                if l >= len(order):raise ValueError(unresolved)
                l = order[l]
        else:
            l, bones = g, entries[parts.mesh]['bones']
        if l >= len(bones):raise ValueError(unresolved)
        return bones[l]
    return bone


def skin(parts, palette, rig_ids, bone, warnings):
    """(ch12 weights, ch13 clone palette indices, extra bones), or None without BLENDINDICES."""
    if 'BLENDINDICES0' not in parts.elements:return None
    ids, _ = parts.elements['BLENDINDICES0']
    n = parts.vertex_count
    if 'BLENDWEIGHTS0' in parts.elements:
        raw, fmt = parts.elements['BLENDWEIGHTS0']
        unit = 65535.0 if fmt == 'R16G16B16A16_UNORM' else 1.0
        sums = raw.reshape(-1, 4).sum(1, dtype=np.float64)
        if ((sums != 0.0) & (np.abs(sums/unit-1.0) >= 0.001)).any():warnings.append('weights_renormalized')
        weights, zero = mesh_codec.normalize_weights(raw)
        if zero:warnings.append('zero_weights_fixed')
    else:
        weights = np.tile(np.float32([1.0, 0.0, 0.0, 0.0]), n)
    own = {m['mesh']: m for m in palette['meshes']}[parts.mesh]['bones']
    index = {}
    for i, b in enumerate(own):index.setdefault(b['source_transform_id'], i)
    extra = []
    def resolve(g):
        record = bone(g); sid = record['source_transform_id']
        if sid not in rig_ids:raise ValueError('unsupported_geometry:unknown_bone:'+str(sid))
        if sid not in index:
            index[sid] = len(own)+len(extra); extra.append(copy.deepcopy(record))
        return index[sid]
    held = weights != 0.0
    named = ids[held]
    # Extra bones enter the palette in first vertex order.
    unique, first, which = np.unique(named, return_index=True, return_inverse=True)
    found = np.empty(len(unique), np.uint32)
    for k in first.argsort():found[k] = resolve(int(unique[k]))
    out = np.zeros(len(ids), np.uint32); out[held] = found[which]
    return weights, out, extra


def same_skin(parts, palette, rig_ids, bone, read_blob):
    t = parts.template
    if not (written(t, 12) and written(t, 13)):return True
    if (skinned := skin(parts, palette, rig_ids, bone, [])) is None:return True
    weights, bones, extra = skinned
    tw, tb = np.frombuffer(read_blob(t[12]), np.float32), np.frombuffer(read_blob(t[13]), np.uint32)
    if extra or weights.shape != tw.shape or bones.shape != tb.shape:return False
    return bool(np.all(np.abs(weights-tw) <= WEIGHT_TOLERANCE) and np.all((bones == tb) | (weights == 0)))


def build(parts, palette, read_blob, rig_ids, bone):
    n, t, warnings = parts.vertex_count, parts.template, list(parts.warnings)
    blobs = {}
    def blob(c):
        if c not in blobs:blobs[c] = read_blob(t[c])
        return blobs[c]
    def constant(c):
        raw, stride = blob(c), t[c]['stride']
        return raw == raw[:stride]*(len(raw)//stride) and len(raw) >= stride
    template_words = np.frombuffer(blob(1), np.uint32) if written(t, 1) else None
    matched = np.array(match(parts, template_words), np.int64)
    known = matched >= 0
    every = bool(known.all())
    positions = parts.elements['POSITION0'][0]
    uvs = parts.elements.get('TEXCOORD0', (None,))[0]
    channels = {}
    words = None
    if 1 in t or parts.outline:
        encoded = parts.elements.get('ENCODEDDATA0', (None,))[0]
        if encoded is None and parts.unmodified and template_words is not None:words = template_words
        elif encoded is not None and mesh_codec.is_packed_tbn(encoded):words = encoded
        else:
            indices = np.concatenate([g for g, _ in parts.groups])
            # Not welded: that would merge the two sides of a double-sided shell.
            normals = mesh_codec.recompute_normals(positions, indices)
            tangents, signs = mesh_codec.recompute_tangents(positions, uvs if uvs is not None else np.zeros(2*n, np.float32), indices, normals)
            words = mesh_codec.encode_tbn(normals, tangents, signs); warnings.append('normals_recomputed')
        if parts.outline and template_words is not None:words = np.where(known, template_words[matched], words)
    if written(t, 6) and 'OUTLINE0' in parts.elements:channels[6] = parts.elements['OUTLINE0'][0].tobytes()
    elif parts.outline and written(t, 6):
        xy = mesh_codec.outline_normals(positions, words)
        xy[known] = np.frombuffer(blob(6), np.float32).reshape(-1, 2)[matched[known]]
        if not every:warnings.append('outline_normals_recomputed')
        channels[6] = xy.tobytes()
    if written(t, 1):channels[1] = words.tobytes()
    elif 1 in t and (t[1]['format'], t[1]['stride']) == FLOAT_TBN:channels[1] = mesh_codec.decode_tbn(words)[0].T.astype(np.float32).tobytes()
    if 2 in t and not constant(2) and (t[2]['format'], t[2]['stride']) == ('R32G32B32A32_SFLOAT', 16) and words is not None:
        _, tangents, signs = mesh_codec.decode_tbn(words)
        channels[2] = np.column_stack([*tangents, signs]).astype(np.float32).tobytes()
    channels[0] = positions.tobytes()
    # A package whose weather effects map from TexCoord5 holds the bind-pose positions there.
    if 9 in t and t[9]['file'] == t[0]['file']:channels[9] = channels[0]
    if uvs is not None and written(t, 4):channels[4] = uvs.tobytes()
    if 'TEXCOORD1' in parts.elements and written(t, 5):channels[5] = parts.elements['TEXCOORD1'][0].tobytes()
    extra = []
    if (12 in t or 13 in t) and (skinned := skin(parts, palette, rig_ids, bone, warnings)):
        weights, bones, extra = skinned
        if written(t, 12):channels[12] = weights.tobytes()
        if written(t, 13):channels[13] = bones.tobytes()
    if 3 in t and parts.color:warnings.append('color0_ignored')
    for c in sorted(t):
        if c in channels:continue
        stride = t[c]['stride']
        if constant(c):channels[c] = blob(c)[:stride]*n
        elif every:channels[c] = b''.join(blob(c)[m*stride:(m+1)*stride] for m in matched)
        else:raise ValueError(f'channel_unresolved:{parts.mesh}:{c}')
    channels = {c: channels[c] for c in sorted(t)}
    width = 2 if n <= 0xFFFF else 4
    groups = [SegmentGroup(g.astype(np.uint16 if width == 2 else np.uint32).tobytes(), width, {}) for g, _ in parts.groups]
    return GeometryResult(GeometryReplacement(parts.mesh, parts.submesh, n, channels, groups, extra), [s for _, s in parts.groups], warnings,
                          list(parts.states))


def component_geometry(mod, component, mesh, source, palette, read_blob, rig_ids, mesh_of_component):
    """The GeometryResult replacing template `mesh` with `component`, or None when it is that mesh's own geometry."""
    parts = read_component(mod, component, mesh, source, read_blob)
    follow_body(parts, mod)
    bone = component_bones(parts, mod, component, palette, mesh_of_component)
    # A part only another shader of RabbitFX changes is the mod's too.
    effects = any('rabbitfx:' in slot for _, files in parts.groups for slot in files)
    second = parts.elements.get('TEXCOORD1', (None,))[0]
    repainted = second is not None and written(parts.template, 5) and not same_uvs(second, np.frombuffer(read_blob(parts.template[5]), np.float32))
    if parts.unmodified and not effects and not repainted and same_skin(parts, palette, rig_ids, bone, read_blob):return None
    return build(parts, palette, read_blob, rig_ids, bone)
