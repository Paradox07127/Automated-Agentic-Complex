"""One layer of cloth from a modelled part. A part with a back wall close behind its front is one cloth, not two."""
import numpy as np
from . import geometry as g


def clean(points, faces):
    """Faces without doubles, lines and a third face at an edge; the points they use."""
    ok = (faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 2] != faces[:, 0])
    faces = faces[ok & (g.normals(points, faces)[1] > 1e-10)]
    faces = faces[np.sort(np.unique(np.sort(faces, 1), axis=0, return_index=True)[1])]
    pairs, owner = g.edges(faces); third = (pairs[2:] == pairs[:-2]).all(1)
    used, faces = np.unique(np.delete(faces, np.unique(owner[2:][third]), 0), return_inverse=True)
    return points[used], faces.reshape(-1, 3)


def neighbours(faces):
    """(face, face, edge) for each edge two faces share."""
    pairs, owner = g.edges(faces); same = (pairs[1:] == pairs[:-1]).all(1)
    return owner[:-1][same], owner[1:][same], pairs[:-1][same]


def front(points, faces, wall):
    """Which faces make the front of a part: all of them for a single sheet, one side for a part with two walls."""
    normal, area = g.normals(points, faces); centre = points[faces].mean(1); behind = np.full(len(faces), -1)
    for sign in (1, -1):
        def facing(rows):
            opposite = normal[rows]@normal.T < -.5
            return opposite & (((centre[None]-centre[rows][:, None])*normal[rows][:, None]).sum(2)*sign < 1e-4)
        found, _, distance = g.nearest(centre, points[faces], facing); found = np.where(distance < wall, found, -1)
        if area[found >= 0].sum() > area[behind >= 0].sum():behind = found
    if area[behind >= 0].sum() < .5*area.sum():return np.ones(len(faces), bool)
    # Smooth patches, then a side for each: patches behind each other lie on two sides, patches that only fold share one.
    a, b, edge = neighbours(faces); length = np.linalg.norm(points[edge[:, 0]]-points[edge[:, 1]], axis=1)
    smooth = (normal[a]*normal[b]).sum(1) > np.cos(np.radians(50)); patch = np.arange(len(faces))
    patch = np.unique(g.components(len(faces), np.stack([a, b], 1)[smooth]), return_inverse=True)[1].reshape(-1); count = patch.max()+1
    size = np.bincount(patch, area); backed = np.bincount(patch, area*(behind >= 0))/size
    rim_length = np.bincount(np.concatenate([patch[a], patch[b]]), np.tile(length*~smooth, 2), count)
    rim = (backed < .4) & (2*size/np.maximum(rim_length, 1e-9) < wall)
    links = np.zeros((count, count)); folds = np.zeros((count, count))
    on = behind >= 0; np.add.at(links, (patch[on], patch[behind[on]]), area[on]); np.add.at(folds, (patch[a], patch[b]), length*~smooth)
    links += links.T; folds += folds.T; links[rim] = links[:, rim] = folds[rim] = folds[:, rim] = 0
    parent, side = np.arange(count), np.zeros(count, int)
    def root(i):
        turn = 0
        while parent[i] != i:turn ^= side[i]; i = parent[i]
        return i, turn
    for table, flip in ((links, 1), (folds, 0)):
        for k in np.argsort(-table, axis=None, kind='stable'):
            i, j = divmod(k, count)
            if table[i, j] <= 0:break
            if i == j:continue
            (i, x), (j, y) = root(i), root(j)
            if i != j:parent[j], side[j] = i, x ^ y ^ flip
    roots = np.array([root(i) for i in range(count)]); keep = np.zeros(count, bool)
    for r in np.unique(roots[~rim, 0]):
        sides = [(roots[:, 0] == r) & (roots[:, 1] == s) & ~rim for s in (0, 1)]; keep |= max(sides, key=lambda s:size[s].sum())
    return keep[patch]
