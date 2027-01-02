"""Plain triangle geometry in NumPy: joining over seams, connected parts, nearest points, rays."""
from concurrent.futures import ThreadPoolExecutor

import numpy as np

GROUPS_AT_ONCE = 8


def weld(points):
    """(welded points, welded number of each point): vertices at one place, which seams in normals and UVs keep apart."""
    places, of = np.unique(np.round(points, 5), axis=0, return_inverse=True)
    return places, of.reshape(-1)


def components(count, faces):
    """A label for each of count points: the lowest number in its connected part."""
    label = np.arange(count)
    while True:
        low = label[faces].min(1); new = label.copy()
        for k in range(faces.shape[1]):np.minimum.at(new, faces[:, k], low)
        new = new[new]
        if (new == label).all():return label
        label = new


def edges(faces):
    """(edges of two points, low first; face of each), one row for each side of each face, equal edges together."""
    pairs = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), 1)
    owner = np.tile(np.arange(len(faces)), 3); order = np.lexsort((owner, pairs[:, 1], pairs[:, 0]))
    return pairs[order], owner[order]


def open_edges(faces):
    """The edges only one face has."""
    unique, count = np.unique(edges(faces)[0], axis=0, return_counts=True)
    return unique[count == 1]


def normals(points, faces):
    """(unit normal, area) of each face."""
    a, b, c = (points[faces[:, k]] for k in range(3)); cross = np.cross(b-a, c-a); length = np.linalg.norm(cross, axis=1)
    return cross/np.maximum(length, 1e-20)[:, None], length/2


def thinness(points, faces):
    """Height over longest edge of each face: 0.87 when its sides are equal, 0 when it is a line."""
    p = points[faces]; longest = np.maximum.reduce([((p[:, k]-p[:, k-1])**2).sum(1) for k in range(3)])
    return 2*normals(points, faces)[1]/np.maximum(longest, 1e-20)


def nearest_pairs(points, corners):
    """(squared distance, weights of the corners) of the nearest point of triangle j to point i, for matching rows."""
    a, b, c = corners[:, 0], corners[:, 1], corners[:, 2]; ab, ac, ap = b-a, c-a, points-a
    dot = lambda u, v:np.einsum('ij,ij->i', u, v)
    d00, d01, d11, d20, d21 = dot(ab, ab), dot(ab, ac), dot(ac, ac), dot(ap, ab), dot(ap, ac)
    det = d00*d11-d01*d01; safe = np.where(det > 1e-20, det, 1)
    v, w = (d11*d20-d01*d21)/safe, (d00*d21-d01*d20)/safe
    best = np.stack([1-v-w, v, w], 1); inside = (det > 1e-20) & (best >= 0).all(1)
    distance = np.where(inside, ((points-np.einsum('ij,ijk->ik', best, corners))**2).sum(1), np.inf)
    for i, j in ((0, 1), (1, 2), (2, 0)):
        side = corners[:, j]-corners[:, i]; t = np.clip(dot(points-corners[:, i], side)/np.maximum(dot(side, side), 1e-20), 0, 1)
        d = ((points-corners[:, i]-t[:, None]*side)**2).sum(1); closer = d < distance
        weights = np.zeros((len(t), 3)); weights[:, i] = 1-t; weights[:, j] = t
        best[closer], distance[closer] = weights[closer], d[closer]
    return distance, best


def groups(points, count):
    """The numbers of points, count at a time, those of a group near each other."""
    order = np.lexsort(np.floor(points/.04).T); return [order[k:k+count] for k in range(0, len(order), count)]


def apart(points, low, high):
    """The squared distance of each point from each box."""
    return sum(np.maximum(0, np.maximum(low[None, :, k]-points[:, None, k], points[:, None, k]-high[None, :, k]))**2 for k in range(3))


def within(points, corners, reach):
    """(point, triangle, distance) of each pair no more than reach apart."""
    low, high = corners.min(1), corners.max(1); found = [(np.zeros(0, int), np.zeros(0, int), np.zeros(0))]
    for rows in groups(points, 128):
        part = points[rows]; near = np.flatnonzero(((low <= part.max(0)+reach) & (high >= part.min(0)-reach)).all(1))
        i, j = np.nonzero(apart(part, low[near], high[near]) <= (reach+1e-9)**2); distance = np.sqrt(nearest_pairs(part[i], corners[near[j]])[0])
        close = distance <= reach; found.append((rows[i[close]], near[j[close]], distance[close]))
    return tuple(np.concatenate(c) for c in zip(*found))


def nearest(points, corners, allowed=None):
    """(triangle, weights of its corners, distance) of the nearest point on triangles for each point.
    allowed(rows) gives for the numbers of some points which triangles each may take."""
    found, weights, distance = np.zeros(len(points), int), np.zeros((len(points), 3)), np.full(len(points), np.inf)
    if not len(corners):return found, weights, distance
    low, high, middle = corners.min(1), corners.max(1), corners.mean(1); size = np.sqrt(((corners-middle[:, None])**2).sum(2).max(1))
    for rows in groups(points, 128):
        part = points[rows]; near = np.arange(len(corners)); may = None
        if allowed is None:
            # No triangle is farther than its middle and its size, and none nearer than the box round it.
            centre = part.mean(0); around = np.sqrt(((part-centre)**2).sum(1).max()); far = (np.sqrt(((middle-centre)**2).sum(1))+size).min()+around+1e-9
            near = np.flatnonzero((np.maximum(0, np.maximum(low-part.max(0), part.min(0)-high))**2).sum(1) <= far**2)
        else:may = allowed(rows)
        far = np.sqrt(sum((part[:, None, k]-middle[None, near, k])**2 for k in range(3)))+size[near]
        if may is not None:far = np.where(may, far, np.inf)
        close = apart(part, low[near], high[near]) <= ((far.min(1)+1e-9)**2)[:, None]
        if may is not None:close &= may
        i, j = np.nonzero(close); d, b = nearest_pairs(part[i], corners[near[j]])
        # The first of those as near, as the pairs of a point come in the order of the triangles.
        order = np.lexsort((d, i)); first = order[np.unique(i[order], return_index=True)[1]]; at = rows[i[first]]
        found[at], weights[at], distance[at] = near[j[first]], b[first], np.sqrt(d[first])
    return found, weights, distance


def spread(points, faces, step):
    """Points all over the faces, no more than about step apart."""
    corners = points[faces]; longest = np.max([np.linalg.norm(corners[:, k]-corners[:, k-1], axis=1) for k in range(3)], 0); count = np.ceil(longest/step).astype(int).clip(1); found = []
    for n in np.unique(count):
        i, j = (k.ravel() for k in np.mgrid[:n+1, :n+1]); inside = i+j <= n; weights = np.stack([i, j, n-i-j], 1)[inside]/n
        found.append(np.einsum('wk,fkx->fwx', weights, corners[count == n]).reshape(-1, 3))
    return np.concatenate(found)


def cast(start, end, corners, before):
    """(ray, face, place on it, whether the face is met from outside) for all faces on the lines from start to end. The
    place is 0 at start and 1 at end; a line begins before (one number for each) ahead of its start."""
    found = [(np.zeros(0, int), np.zeros(0, int), np.zeros(0), np.zeros(0, bool))]; low, high = corners.min(1), corners.max(1); start0 = start-before[:, None]*(end-start)
    least, most = np.minimum(start0, end), np.maximum(start0, end)
    def meet(rows):
        near = np.flatnonzero((low <= most[rows].max(0)).all(1) & (high >= least[rows].min(0)).all(1))
        i, k = np.nonzero((low[None, near] <= most[rows][:, None]).all(2) & (high[None, near] >= least[rows][:, None]).all(2)); ray, face = rows[i], near[k]
        o, d, c = start[ray], (end-start)[ray], corners[face]; u, v = c[:, 1]-c[:, 0], c[:, 2]-c[:, 0]; n = np.cross(u, v)
        slope = (n*d).sum(1); safe = np.where(np.abs(slope) > 1e-14, slope, np.inf); t = ((c[:, 0]-o)*n).sum(1)/safe; q = np.cross(o-c[:, 0], d)
        a, b = -(v*q).sum(1)/safe, (u*q).sum(1)/safe; met = (a >= 0) & (b >= 0) & (a+b <= 1) & (t <= 1) & (t >= -before[ray]) & np.isfinite(safe)
        return ray[met], face[met], t[met], slope[met] < 0
    with ThreadPoolExecutor(GROUPS_AT_ONCE) as pool:found += pool.map(meet, groups(start, 64))
    return tuple(np.concatenate(c) for c in zip(*found))


def across(axis):
    """Two unit directions square to axis and to each other."""
    side = np.cross(axis, np.eye(3)[np.abs(axis).argmin()]); side /= np.linalg.norm(side)
    return side, np.cross(axis, side)


def frames(corners):
    """The frame of each triangle, columns x along its first edge, y, z its normal."""
    x = corners[:, 1]-corners[:, 0]; x = x/np.linalg.norm(x, axis=1)[:, None]
    z = np.cross(x, corners[:, 2]-corners[:, 0]); z /= np.linalg.norm(z, axis=1)[:, None]
    return np.stack([x, np.cross(z, x), z], 2)
