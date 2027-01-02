"""Ties the vertices that are drawn to the triangles of the cloth."""
import numpy as np
from . import geometry as g


def bind(cloth, garment, lower):
    """[(mesh, level, vertex numbers, triangle, weights of its corners, offset in the triangle's frame)]."""
    corners = cloth.points[cloth.faces]; frame = g.frames(corners); anchors = {}; found = {}
    def home(number):
        return np.isin(cloth.layer, [k for k, part in enumerate(cloth.pieces) if part == number or cloth.role[number] != 'cloth'])
    levels = {(p.mesh, p.level): [] for p in garment.parts}
    for number, part in enumerate(garment.parts):levels[part.mesh, part.level].append((part, [number]))
    for (mesh, level), parts in {**levels, **lower}.items():
        rows = []
        for part, numbers in parts:
            number = numbers[0]
            if cloth.role[number] == 'hard':
                if number not in anchors:
                    faces = np.flatnonzero(home(number)); k, w, d = g.nearest(garment.parts[number].points, corners[faces]); anchors[number] = faces[k[d.argmin()]], w[d.argmin()]
                k, w = anchors[number]; triangle, weights = np.full(len(part.points), k), np.tile(w, (len(part.points), 1))
            else:
                faces = np.flatnonzero(np.any([home(n) for n in numbers if cloth.role[n] != 'hard'], 0)); triangle, weights, _ = g.nearest(part.points, corners[faces]); triangle = faces[triangle]
            triangle, weights = triangle[part.of], weights[part.of]; offset = np.einsum('ikj,ik->ij', frame[triangle], part.rest-np.einsum('ij,ijk->ik', weights, corners[triangle]))
            rows.append((part.vertices, triangle, weights, offset))
        columns = [np.concatenate(c) for c in zip(*rows)]; order = np.argsort(columns[0]); found[mesh, level] = [c[order] for c in columns]
    return [(mesh, level, *columns) for (mesh, level), columns in sorted(found.items())]
