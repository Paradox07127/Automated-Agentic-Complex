"""Vertex and index codecs for importing a mod's or a model's geometry: packed TBN (ch1, laid out as the game's character vertex
shader decodes it), outline normals (ch6), weights, indices. Buffers go in as bytes or arrays of their interleaved components."""
import numpy as np

PACKED = 1 << 30
WELD_CELLS = 1.0/1e-4  # grid cells per metre
# A ch1 field is a 10-bit two's complement value over 511.
FIELD = np.array([(v - 1024 if v >= 512 else v)/511.0 for v in range(1024)])


def _array(data, dtype):return np.frombuffer(data, dtype) if isinstance(data, (bytes, bytearray, memoryview)) else np.asarray(data, dtype)


def _columns(data, width):return _array(data, np.float32).reshape(-1, width).astype(np.float64).T


def _rounded(values):
    """The nearest integers, ties to even."""
    if not np.isfinite(values).all():raise ValueError('not_finite')
    return np.rint(values).astype(np.int64)


def _dot(a, b):return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]


def _cross(a, b):return np.stack([a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]])


def _sums(at, values, count):
    """The sum over `values` (3, k) of those whose `at` is each of 0..count-1, added in their order."""
    return np.stack([np.bincount(at, v, count) for v in values])


def _unfold(x, y, z):
    """x and y of the octahedral map, its lower half (z < 0) folded out."""
    return (np.where(z < 0.0, (1.0 - np.abs(y))*np.where(x >= 0.0, 1.0, -1.0), x),
            np.where(z < 0.0, (1.0 - np.abs(x))*np.where(y >= 0.0, 1.0, -1.0), y))


def _frame(fx, fy):
    """(normal n, r = (n.y-n.z, n.z-n.x, n.x-n.y), b = n×r) of the two octahedral fields; the shader's tangent basis is r, b."""
    z = 1.0 - np.abs(fx) - np.abs(fy)
    n = np.stack([*_unfold(fx, fy, z), z])
    n = n*(1.0/np.sqrt(_dot(n, n)))
    r = np.stack([n[1] - n[2], n[2] - n[0], n[0] - n[1]])
    r = r*(1.0/np.sqrt(_dot(r, r)))
    return n, r, _cross(n, r)


def is_packed_tbn(ch1):
    """Whether every ch1 word carries the packed flag (bit 30), so the shader decodes it rather than reading ch1/ch2 as floats."""
    return bool((_array(ch1, np.uint32) & PACKED).all())


def decode_tbn(ch1):
    """(normals, tangents, signs ±1) of packed ch1 words, the vectors as (3, n), decoded as the game's vertex shader does."""
    words = _array(ch1, np.uint32)
    if not is_packed_tbn(words):raise ValueError('unpacked_tbn')
    n, r, b = _frame(FIELD[words & 1023], FIELD[(words >> 10) & 1023])
    # The third field picks a direction in the basis on a diamond.
    z = FIELD[(words >> 20) & 1023]
    s = np.where(z < 0.0, -1.0, 1.0)
    a = 1.0 - 2.0*z*s; c = s*(1.0 - np.abs(a))
    l = 1.0/np.sqrt(a*a + c*c)
    return n, r*(a*l) + b*(c*l), np.where(words >> 31, 1, -1)


def encode_tbn(normals, tangents, signs):
    """The inverse of `decode_tbn`; the tangent is coded against the basis of the quantized normal, the one the shader rebuilds."""
    l = np.abs(normals[0]) + np.abs(normals[1]) + np.abs(normals[2])
    qx, qy = (_rounded(v*511.0) for v in _unfold(normals[0]/l, normals[1]/l, normals[2]))
    _, r, b = _frame(FIELD[qx & 1023], FIELD[qy & 1023])
    a, c = _dot(tangents, r), _dot(tangents, b)
    l = np.abs(a) + np.abs(c)
    qz = _rounded((1.0 - np.divide(a, l, out=np.ones_like(a), where=l > 0.0))*255.5)
    qz = np.where(c < 0.0, -qz, qz)
    return ((qx & 1023) | (qy & 1023) << 10 | (qz & 1023) << 20 | PACKED | np.where(np.asarray(signs) > 0, 1 << 31, 0)).astype(np.uint32)


def weld(positions):
    """The group of each vertex: vertices whose xyz round to the same cell share one."""
    return np.unique(_rounded(_columns(positions, 3)*WELD_CELLS), axis=1, return_inverse=True)[1].reshape(-1)


def _unit(v):
    """The (3, n) vectors normalized; a zero one becomes +Z."""
    l = np.sqrt(_dot(v, v))
    out = np.divide(v, l, out=np.zeros_like(v), where=l > 0.0)
    out[2][~(l > 0.0)] = 1.0
    return out


def _triangles(indices):return np.asarray(indices)[:len(indices)//3*3].reshape(-1, 3)


def recompute_normals(positions, indices):
    """Unit vertex normals (3, n): the area-weighted sum of cross(p1-p0, p2-p0) over the triangles at each vertex; +Z for a vertex
    no triangle reaches."""
    p = _columns(positions, 3); tri = _triangles(indices); a, b, c = tri.T
    faces = _cross(p[:, b] - p[:, a], p[:, c] - p[:, a])
    return _unit(_sums(tri.ravel(), np.repeat(faces, 3, 1), p.shape[1]))


def recompute_tangents(positions, uvs, indices, normals):
    """(unit tangents (3, n), signs ±1): per vertex, the triangles' dP/dU summed and made orthogonal to the normal, and the sign of
    (N×T)·dP/dV; a vertex with no usable UV area gets the shader's zero-code tangent of its normal."""
    p, (u, v), n = _columns(positions, 3), _columns(uvs, 2), normals
    tri = _triangles(indices); a, b, c = tri.T
    du1, dv1, du2, dv2 = u[b] - u[a], v[b] - v[a], u[c] - u[a], v[c] - v[a]
    det = du1*dv2 - du2*dv1
    used = det != 0.0
    tri = tri[used]; a, b, c = tri.T; du1, dv1, du2, dv2 = du1[used], dv1[used], du2[used], dv2[used]; r = 1.0/det[used]
    e1, e2 = p[:, b] - p[:, a], p[:, c] - p[:, a]
    along_u, along_v = (_sums(tri.ravel(), np.repeat(f, 3, 1), p.shape[1]) for f in ((e1*dv2 - e2*dv1)*r, (e2*du1 - e1*du2)*r))
    t = along_u - n*_dot(n, along_u)
    l = np.sqrt(_dot(t, t))
    zero = np.stack([n[1] - n[2], n[2] - n[0], n[0] - n[1]])
    t = np.where(l > 0.0, np.divide(t, l, out=np.zeros_like(t), where=l > 0.0), zero/np.sqrt(_dot(zero, zero)))
    return t, np.where(_dot(_cross(n, t), along_v) < 0.0, -1, 1)


def outline_normals(positions, ch1):
    """ch6 xy of each vertex as (n, 2): the summed unit ch1 normals of the vertices welded with it, normalized, in its ch1 TBN,
    rounded to 1/127; the shader takes z ≥ 0."""
    n, t, signs = decode_tbn(ch1)
    groups = weld(positions)
    p = _unit(_sums(groups, n, groups.max(initial=-1) + 1))[:, groups]
    return np.stack([_rounded(_dot(p, t)*127.0)/127.0, _rounded(_dot(p, _cross(n, t))*signs*127.0)/127.0], 1).astype(np.float32)


def normalize_weights(weights):
    """(weights scaled to sum 1 per vertex, number of all-zero vertices); an all-zero vertex becomes (1, 0, 0, 0)."""
    columns = _columns(weights, 4)
    sums = columns[0] + columns[1] + columns[2] + columns[3]
    columns = columns*np.divide(1.0, sums, out=np.zeros_like(sums), where=sums != 0.0)
    columns[0][sums == 0.0] = 1.0
    return columns.T.astype(np.float32).ravel(), int((sums == 0.0).sum())


def widen_indices(data, component_bytes):
    """u16 or u32 index bytes as u32."""
    if component_bytes not in (2, 4):raise ValueError(f'index_component_bytes:{component_bytes}')
    return np.frombuffer(data, np.uint16 if component_bytes == 2 else np.uint32).astype(np.uint32)


def concat_ranges(indices, ranges, vertex_count):
    """The (first, count, base_vertex) ranges of `indices` joined, each index plus its base vertex and checked < `vertex_count`."""
    parts = [np.empty(0, np.uint32)]
    for first, count, base in ranges:
        if first < 0 or count < 0 or first + count > len(indices):raise ValueError(f'range {first}+{count} exceeds {len(indices)} indices')
        if base < 0:raise ValueError(f'base vertex {base} is negative')
        part = indices[first:first + count]
        if not count:continue
        if int(part.max()) + base >= vertex_count:raise ValueError(f'index {int(part.max()) + base} is not below the vertex count {vertex_count}')
        parts.append(part + np.uint32(base))
    return np.concatenate(parts)
