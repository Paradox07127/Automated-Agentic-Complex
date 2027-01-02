"""Ties the vertices that are drawn to the triangles of the cloth."""
import numpy as np
from . import geometry as g
from .parts import LIMITS


def anchors(cloth, garment, corners):
    """{number of a hard part: (triangle, weights)}: where it is nearest to the cloth, and for one that does not lie on
    the cloth the same as the hard part it touches, so that a chain moves as one."""
    hard = [n for n, role in cloth.role.items() if role == 'hard']; parts = garment.parts; own, away = {}, {}
    for n in hard:k, w, d = g.nearest(parts[n].points, corners); own[n], away[n] = (k[d.argmin()], w[d.argmin()]), d.min()
    def gap(a, b):return min((g.nearest(x.points, near)[2].min() for x, y in ((a, b), (b, a)) if len(near := x.near(y))), default=np.inf)
    hangs = {n: (np.inf, None) for n in hard if away[n] > LIMITS['touch']}; new = [n for n in hard if n not in hangs]; found = {n: own[n] for n in new}
    while hangs:
        for n in hangs:hangs[n] = min([hangs[n], *((gap(parts[n], parts[m]), m) for m in new)], key=lambda one:one[0])
        one = min(hangs, key=lambda n:(hangs[n][0], away[n])); touches, by = hangs.pop(one)
        found[one] = found[by] if touches < LIMITS['touch'] else own[one]; new = [one]
    return found


def bind(cloth, garment, lower):
    """[(mesh, level, vertex numbers, triangle, weights of its corners, offset in the triangle's frame)]."""
    corners = cloth.points[cloth.faces]; frame = g.frames(corners); fixed = anchors(cloth, garment, corners); found = {}
    part_of = np.array(cloth.pieces)[cloth.layer]; on = {n: n for n, role in cloth.role.items() if role == 'cloth'}
    for n, role in cloth.role.items():
        if role == 'trim':on[n] = np.bincount(part_of[g.nearest(garment.parts[n].points, corners)[0]]).argmax()
    levels = {(p.mesh, p.level): [] for p in garment.parts}
    for part, numbers in [*((part, [number]) for number, part in enumerate(garment.parts)), *((part, [number]) for part, number in garment.others)]:levels.setdefault((part.mesh, part.level), []).append((part, numbers))
    for (mesh, level), parts in {**levels, **lower}.items():
        rows = []
        for part, numbers in parts:
            if cloth.role[numbers[0]] == 'hard':
                k, w = fixed[numbers[0]]; triangle, weights = np.full(len(part.points), k), np.tile(w, (len(part.points), 1))
            else:
                soft = [n for n in numbers if cloth.role[n] != 'hard']; faces = np.flatnonzero(np.isin(part_of, [on[n] for n in soft])); triangle, weights, away = g.nearest(part.points, corners[faces]); triangle = faces[triangle]
                # A trim that goes on over a seam follows the next sheet there.
                past = away > LIMITS['touch']
                if past.any() and any(cloth.role[n] == 'trim' for n in soft):triangle[past], weights[past], _ = g.nearest(part.points[past], corners)
            triangle, weights = triangle[part.of], weights[part.of]; offset = np.einsum('ikj,ik->ij', frame[triangle], part.rest-np.einsum('ij,ijk->ik', weights, corners[triangle]))
            rows.append((part.vertices, triangle, weights, offset))
        columns = [np.concatenate(c) for c in zip(*rows)]; order = np.unique(columns[0], return_index=True)[1]; found[mesh, level] = [c[order] for c in columns]
    return [(mesh, level, *columns) for (mesh, level), columns in sorted(found.items())]
