"""Plain triangle geometry in NumPy: joining over seams, connected parts, nearest points, rays."""
import numpy as np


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


def nearest(points, corners, allowed=None):
    """(triangle, weights of its corners, distance) of the nearest point on triangles for each point.
    allowed(rows) gives for a slice of the points which triangles each may take."""
    found, weights, distance = np.zeros(len(points), int), np.zeros((len(points), 3)), np.full(len(points), np.inf)
    step = max(1, 400000//max(len(corners), 1))
    for start in range(0, len(points), step):
        rows = slice(start, start+step); part = points[rows]; n, m = len(part), len(corners)
        d, b = nearest_pairs(np.repeat(part, m, 0), np.tile(corners, (n, 1, 1))); d = d.reshape(n, m)
        if allowed is not None:d = np.where(allowed(rows), d, np.inf)
        k = d.argmin(1); i = np.arange(n); found[rows], weights[rows], distance[rows] = k, b.reshape(n, m, 3)[i, k], np.sqrt(d[i, k])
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
    order = np.lexsort(np.floor(end/.04).T)
    for rows in np.array_split(order, len(order)//64+1):
        if not len(rows):continue
        box = np.concatenate([start0[rows], end[rows]]); near = np.flatnonzero((low <= box.max(0)).all(1) & (high >= box.min(0)).all(1))
        o, d, c = start[rows][:, None], (end-start)[rows][:, None], corners[near][None]; u, v = c[:, :, 1]-c[:, :, 0], c[:, :, 2]-c[:, :, 0]; n = np.cross(u, v)
        slope = (n*d).sum(2); safe = np.where(np.abs(slope) > 1e-14, slope, np.inf); t = ((c[:, :, 0]-o)*n).sum(2)/safe; q = np.cross(o-c[:, :, 0], d)
        a, b = -(v*q).sum(2)/safe, (u*q).sum(2)/safe; ray, face = np.nonzero((a >= 0) & (b >= 0) & (a+b <= 1) & (t <= 1) & (t >= -before[rows][:, None]) & np.isfinite(safe))
        found.append((rows[ray], near[face], t[ray, face], slope[ray, face] < 0))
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
